import { exportOperation } from "../../shared/action-operations.js"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { TABLE_EXPORT_LIMIT, tableExportOptionsSchema, type TableExportQuery, type TableExportRequest } from "../../shared/schemas/table-export.js"
import { apiSnapshotScope } from "./bindings.js"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { allExportFields } from "../datasources/contracts.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { encodeTableExport, exportMediaTypes } from "./export-format.js"
import { prepareComponentQuery, assertComponentScope, type WorkspaceSources } from "./runtime.js"
import { assertWorkspaceRevision } from "./saved-queries.js"
import type { WorkspaceStore } from "./store.js"

type Actor = { session: string; signal: AbortSignal; assertCurrent(): void }
type Sources = WorkspaceSources & Pick<DatasourceService, "queryDetails" | "isScopeCurrent"> & Partial<Pick<DatasourceService, "api">>
const lifetime = 120_000

function changed(): never {
    throw new ServiceError("conflict", "数据、查询条件或权限已变化，请刷新表格后重新导出。", "export_conflict")
}

function forbidden(): never {
    throw new ServiceError("forbidden", "当前表格或所选字段不允许导出。", "export_forbidden")
}

function selectedRows(rows: WorkspaceQueryRow[], { fields, selected }: TableExportRequest) {
    if (!selected) return rows
    return selected.map(({ index, values }) => {
        const row = rows[index]
        if (!row || fields.some((field, i) => !Object.hasOwn(row, field) || !isDeepStrictEqual(row[field], values[i]))) changed()
        return row
    })
}

export class TableExports {
    readonly mediaTypes = exportMediaTypes
    readonly #key = randomBytes(32)
    #active = 0

    constructor(
        private readonly store: Pick<WorkspaceStore, "requireWorkspace" | "revision">,
        private readonly sources: Sources,
        private readonly catalog: ReadActionCatalog,
    ) {}

    async options(id: string, input: TableExportQuery, actor: Actor) {
        const { fields, sign, check, plan, snapshot } = await this.prepare(id, input, actor)
        // Compile without reading records, so unsupported filters and sorts fail before a ticket is issued.
        if (!snapshot) await this.sources.queryDetails(plan.query, "rows", plan.options)
        check()
        return tableExportOptionsSchema.parse({ fields, limit: TABLE_EXPORT_LIMIT, token: sign(Date.now() + lifetime),
            ...(snapshot && { snapshotComplete: snapshot.complete }) })
    }

    async download(id: string, input: TableExportRequest, actor: Actor) {
        if (this.#active >= 2) throw new ServiceError("rate_limited", "已有导出任务正在执行，请稍后重试。")
        this.#active++
        const signal = AbortSignal.any([actor.signal, AbortSignal.timeout(60_000)])
        try {
            return await this.run(id, input, { ...actor, signal })
        } catch (error) {
            if (signal.aborted) throw new ServiceError("unavailable", "导出已取消或超时，请稍后重试。", "export_cancelled")
            throw error
        } finally { this.#active-- }
    }

    private async prepare(id: string, { revision, componentId, params, api }: TableExportQuery, actor: Actor) {
        actor.assertCurrent()
        actor.signal.throwIfAborted()
        const saved = this.store.requireWorkspace(id)
        assertWorkspaceRevision(saved.revision, revision)
        const { document } = saved
        const table = document.components.find(c => c.id === componentId)
        if (table?.type !== "table" || !!document.queries.find(q => q.id === table.queryId)?.api !== !!api) forbidden()
        if (document.actions?.some(a => a.trigger.componentId === componentId && a.operation === exportOperation.id)) {
            throw new ServiceError("forbidden", "请使用此表格已配置的导出操作。")
        }
        let fields: string[] = []
        const plan = await prepareComponentQuery(this.sources, document, componentId, params ?? {}, {
            pageInfo: true, signal: actor.signal, exportFields: allowed => { fields = allowed },
        }, { kind: "saved", catalog: this.catalog })
        const checkScope = () => {
            actor.assertCurrent()
            actor.signal.throwIfAborted()
            assertWorkspaceRevision(this.store.revision(id), revision)
            assertComponentScope(this.sources, this.catalog, plan.options)
        }
        checkScope()
        if (!fields.length || !plan.options.prepared) forbidden()
        const snapshot = api && this.sources.api?.pages.exportSnapshot({
            ...plan, automatic: false, session: actor.session, signal: actor.signal, check: checkScope,
            scope: apiSnapshotScope({ kind: "saved", id, revision }), params: { inputs: api.inputs },
        }, api.snapshotId)
        if (api && !snapshot) forbidden()
        // Stateless and session-bound. The client never receives the query, policy or metadata used in the MAC.
        const sign = (expires: number) => {
            const stamp = [actor.session, id, revision, componentId, params, api, fields, plan.query, plan.options.prepared, expires]
            return expires + "." + createHmac("sha256", this.#key).update(JSON.stringify(stamp)).digest("base64url")
        }
        return { plan, table, fields, sign, snapshot, check: snapshot?.check ?? checkScope }
    }

    private async run(id: string, input: TableExportRequest, actor: Actor) {
        const { fields, format, token, scope } = input
        const expires = Number(token.split(".")[0])
        if (Date.now() >= expires) changed()
        const prepared = await this.prepare(id, input, actor)
        if (fields.some(name => !prepared.fields.includes(name))) forbidden()
        const verify = (sign: typeof prepared.sign) => {
            if (Date.now() >= expires || !timingSafeEqual(Buffer.from(token), Buffer.from(sign(expires)))) changed()
        }
        verify(prepared.sign)
        const { plan, check, table, snapshot } = prepared
        check()
        // One bounded statement avoids combining pages from different orderings during concurrent updates.
        const options = scope === "all" ? { ...plan.options, [allExportFields]: fields } : plan.options
        const result = snapshot ? await snapshot.rows(scope === "all" ? fields : undefined)
            : await this.sources.execute(plan.query, "rows", options)
        check()
        if (result.length > TABLE_EXPORT_LIMIT) {
            throw new ServiceError("invalid_input", `导出最多支持 ${TABLE_EXPORT_LIMIT} 条，请缩小查询范围。`, "export_limit")
        }
        const rows = scope === "all" ? result : selectedRows(result.slice(0, plan.query.limit), input)
        // A physical schema can change independently of the server's permission revision.
        const latest = await this.prepare(id, input, actor)
        verify(latest.sign)
        const columns = fields.map(field => ({ field, label: table.columns?.find(c => c.field === field)?.label ?? field }))
        const file = encodeTableExport(format, columns, rows)
        latest.check()
        return file
    }
}
