import { bindNativeRead, recordIdentity, resolveQueryTable } from "../datasources/query-binding.js"
import { recordConditions } from "../datasources/sql/record-conditions.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { formMutation } from "./record-form.js"
import { blocksRecordWrites } from "../../shared/datasource-metadata.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { insertFingerprints } from "./database-inserts.js"
import { grantResultSchema, insertReviewSchema, type ReconcileInsert } from "../../shared/schemas/database.js"
import { databasePreviewSchema, statementResultSchema, type DatabaseApproval, type GrantInput, type DatabaseInput, type SqlInput, type WriteGrant } from "../../shared/schemas/database.js"
import type { TableAccess } from "../../shared/schemas/source-access.js"
import { getQueryRelations } from "../datasources/query-relations.js"
import type { Datasource } from "../datasources/contracts.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceService } from "../datasources/service.js"
import { isReadStatement } from "../datasources/sql/syntax.js"
import { planMutation } from "../datasources/sql/mutation.js"
import { bindWrite, checkGrant, unavailableWrite, type ChangeRow } from "../datasources/sql/write-plan.js"
import { runMutation, writeIdentity } from "../datasources/sql/write-driver.js"
import type { Storage } from "../storage.js"
import { ServiceError } from "../errors.js"
import type { ActionCaller } from "./bindings.js"
import { DatabaseLedger } from "./database-ledger.js"
import { effectiveAccess, allowField, policyTable, restricted } from "../datasources/access-policy.js"

type Table = Pick<GrantInput, "datasourceId" | "table">

// The approval preview must be possible under the same policy when a grant is issued and when it is used.
function previewFields(rule: TableAccess | undefined, key: string, grant: WriteGrant) {
    const visible = [...new Set([key, ...grant.columns])]
    for (const name of visible) allowField(rule, name)
    const canInsert = grant.operations.includes("insert") && grant.columns.length > 0
    const canUpdate = grant.operations.includes("update") && grant.columns.some(name => name !== key)
    if (!grant.operations.includes("delete") && !canInsert && !canUpdate) restricted()
    return visible
}

export class DatabaseService {
    private readonly ledger: DatabaseLedger
    private readonly active = new Set<string>()
    private preparing = 0

    constructor(private readonly storage: Storage, private readonly sources: DatasourceService,
        private readonly requireSource: (id: string) => Datasource, private readonly revision: (id: string) => number | undefined,
        private readonly workspace: (id: string) => StoredWorkspace) {
        this.ledger = new DatabaseLedger(storage)
    }

    private source(id: string) {
        const source = this.requireSource(id)
        if (isApiEngine(source.engine)) unavailableWrite()
        return source
    }

    recover() { this.ledger.recover() }
    assertConnectionMutable(id: string, passwordOnly: boolean) {
        if (this.active.has(id) || this.ledger.usesDatasource(id, passwordOnly)) {
            throw new ServiceError("conflict", "仍有写入正在执行或新增结果待核对。请先核对结果。如密码已失效，请在写入结束后仅更新原账号的密码。", "database_operation_pending")
        }
    }

    async inspect(input: SqlInput, caller: ActionCaller) {
        const { sql, datasourceId: id } = input
        caller.assertCurrent()
        const source = this.source(id)
        if (isReadStatement(sql)) {
            const schema = await this.sources.describe(id)
            caller.assertCurrent()
            const relations = getQueryRelations(schema.tables, schema.preferences.relations, source.engine, id)
            const access = effectiveAccess(schema.preferences.access, schema.tables)
            const { query, columns } = bindNativeRead({ id: "inspect", datasourceId: id, sql, parameters: input.parameters },
                schema.tables, source.engine, relations, access)
            await this.sources.prepareRead(query, undefined, { prepared: { id, schema } })
            caller.assertCurrent()
            return statementResultSchema.parse({ kind: "query", table: query.table, identity: query.identity, annotations: query.annotations,
                fields: columns.map(({ name, type }) => ({ name, type })) })
        }
        if (input.parameters) throw new ServiceError("invalid_input", "写入提案不接受查询参数。")
        const { table, operation } = planMutation(sql)
        if (source.engine === "file") unavailableWrite()
        // The admin must be able to identify and revoke an existing grant even if the target is offline.
        // This only parses a statement. Neither a preview nor a grant is issued here.
        if (!this.ledger.grant(id, table).grant) {
            const schema = await this.sources.describe(id)
            caller.assertCurrent()
            if (!schema.tables.some(t => t.name === table)) unavailableWrite()
        }
        return statementResultSchema.parse({ kind: "mutation", table, operation })
    }

    private grantSnapshot(binding: string, revision: string | null, session: string) {
        return this.storage.fingerprint(JSON.stringify(["grant-snapshot/v1", binding, revision, session]))
    }

    async grant({ datasourceId, table }: Table, caller: ActionCaller) {
        caller.assertCurrent()
        this.source(datasourceId)
        const prior = this.ledger.grant(datasourceId, table)
        let view

        // A disconnected database is not evidence of revocation. Keep only the revision needed for an explicit revoke.
        let status: "active" | "stale" | "unavailable"
        try {
            const { binding, target, rule, metadata } = await this.resource({ datasourceId, table })
            status = prior.binding === binding ? "active" : "stale"
            if (status === "active" && prior.grant) previewFields(rule, checkGrant(target, prior.grant), prior.grant)
            // Use a single table read for both the visible controls and the signed binding.
            view = {
                snapshot: this.grantSnapshot(binding, prior.revision, caller.session),
                editor: { metadataRevision: metadata, columns: target.columns.filter(column => rule.columns.some(c => c.name === column.name)).map(({ name, type }) => ({ name, type })) },
            }
        } catch (error) {
            status = error instanceof ServiceError && error.code === "forbidden" ? "stale" : "unavailable"
        }
        caller.assertCurrent()
        this.source(datasourceId)
        const current = this.ledger.grant(datasourceId, table)
        if (current.revision !== prior.revision) throw new ServiceError("conflict", "表权限已变化，请重新打开。")
        return grantResultSchema.parse({
            status: current.grant ? status : "none", grant: status === "active" ? current.grant : null, revision: current.revision, ...view,
        })
    }

    private identity(source: Datasource) {
        return this.storage.fingerprint(JSON.stringify([source.id, source.engine, writeIdentity(source, this.storage.dataDir)]))
    }

    private async resource({ datasourceId, table }: Table) {
        const source = this.source(datasourceId)
        if (source.engine === "file") unavailableWrite()
        const identity = this.identity(source)
        const schema = await this.sources.describe(datasourceId)
        const target = schema.tables.find(t => t.name === table)
        if (schema.warnings.some(w => w.code.endsWith("_truncated"))) {
            throw new ServiceError("unavailable", "数据源结构不完整，无法核对表权限。")
        }
        if (!target) unavailableWrite()
        if (!this.sources.isScopeCurrent(datasourceId, schema.preferences.revision) || this.identity(this.source(datasourceId)) !== identity) {
            throw new ServiceError("conflict", "数据源已变化，请重新检查权限。")
        }
        const rule = policyTable(effectiveAccess(schema.preferences.access, schema.tables), table)
        const binding = this.storage.fingerprint(JSON.stringify([identity, target, schema.preferences.revision]))
        return { source, target, binding, identity, rule, metadata: schema.preferences.revision }
    }

    async authorize(input: GrantInput, caller: ActionCaller) {
        caller.assertCurrent()
        if (!input.confirmed) unavailableWrite()
        this.source(input.datasourceId)
        if (!input.grant) return grantResultSchema.parse({ ...this.ledger.authorize(input, ""), status: "none" })
        const changed = () => new ServiceError("conflict", "数据源配置已变化，请重新打开表权限。", "database_grant_changed")
        const { binding, target, rule, metadata } = await this.resource(input).catch(error => {
            caller.assertCurrent()
            if (error instanceof ServiceError) throw changed()
            throw error
        })
        if (input.snapshot !== this.grantSnapshot(binding, input.revision, caller.session) ||
            input.metadataRevision !== undefined && input.metadataRevision !== metadata) {
            throw changed()
        }
        previewFields(rule, checkGrant(target, input.grant), input.grant)
        caller.assertCurrent()
        return grantResultSchema.parse({ ...this.ledger.authorize(input, binding), status: "active" })
    }

    private async preparePlan(input: DatabaseInput, caller: ActionCaller) {
        caller.assertCurrent()
        const form = "keys" in input ? formMutation(input, this.workspace(input.workspace.id)) : undefined
        const mutation = "sql" in input ? planMutation(input.sql) : form!.mutation
        const { datasourceId: id, workspace } = input
        if (!form && workspace && !workspaceSourceIds(this.workspace(workspace.id).document).includes(id)) unavailableWrite()
        const { source, binding, target, identity, rule, metadata } = await this.resource({ datasourceId: id, table: mutation.table })
        const allowed = this.ledger.grant(id, mutation.table)
        if (!allowed.grant) unavailableWrite()
        if (allowed.binding !== binding) {
            throw new ServiceError("forbidden", "写入授权已失效。请在 SQL 编辑器打开「表权限」，核对范围后重新授权。", "database_grant_stale")
        }
        let saved: Parameters<typeof bindWrite>[4]
        if (form) {
            // Re-validate the saved projection and its real key on every
            // preview and dispatch, even after a fresh grant was issued.
            if (blocksRecordWrites(target)) unavailableWrite()
            const { dataset } = resolveQueryTable(form.query, [target], source.engine, [], "", { version: 3, tables: [rule] })
            if (!dataset || recordIdentity(dataset) !== form.key) unavailableWrite()
            if (mutation.operation !== "insert") {
                const fields = recordConditions(form.query, source.engine).map(c => c.field)
                const predicate = dataset.inspection?.predicate
                if (!dataset.inspection || !!fields.length !== !!predicate) unavailableWrite()
                if (predicate) saved = { fields, predicate }
            }
        }
        const plan = bindWrite(source, target, allowed.grant, mutation, saved)
        if (form && "keys" in input) {
            const type = datasourceFieldType(target.columns.find(column => column.name === plan.key)!.type, source.engine)
            if (form.key !== plan.key || input.keys.some(key => typeof key === "number" && type !== "integer") ||
                new Set(input.keys.map(String)).size !== input.keys.length) unavailableWrite()
        }
        const visible = previewFields(rule, plan.key, allowed.grant)
        for (const field of mutation.columns) allowField(rule, field)
        for (const condition of mutation.conditions) allowField(rule, condition.field)
        const stamp = this.storage.fingerprint(JSON.stringify([binding, metadata, allowed.revision, input, plan]))
        const check = () => {
            caller.assertCurrent()
            if ((workspace && this.revision(workspace.id) !== workspace.revision) ||
                this.ledger.grant(id, mutation.table).revision !== allowed.revision ||
                !this.sources.isScopeCurrent(id, metadata) || this.identity(this.source(id)) !== identity) {
                throw new ServiceError("conflict", "授权或工作台已变化，请重新预览。")
            }
        }
        check()
        const insertRows = insertFingerprints(this.storage, id, mutation, plan)
        return { mutation, source, plan, visible, stamp, check, insertRows, metadata }
    }

    async reviewInsert(input: DatabaseInput, caller: ActionCaller) {
        const { mutation: { table }, source, insertRows, stamp, check } = await this.preparePlan(input, caller)
        if (!insertRows) unavailableWrite()
        check()
        const review = this.ledger.reviewInsert(source.id, table, insertRows, stamp, caller.session)
        return insertReviewSchema.parse({ ...review, datasourceId: source.id, table, source: source.name })
    }

    async reconcileInsert(receipt: ReconcileInsert, caller: ActionCaller) {
        const { mutation: { table }, insertRows, stamp, check } = await this.preparePlan(receipt.input, caller)
        if (!insertRows) unavailableWrite()
        return this.ledger.reconcileInsert(receipt, table, insertRows, stamp, caller.session, check)
    }

    async prepare(input: DatabaseInput, caller: ActionCaller) {
        if (this.preparing >= 4) throw new ServiceError("rate_limited", "正在预检其他操作，请稍后再试。")
        this.preparing++
        try { return await this.preview(input, caller) } finally { this.preparing-- }
    }

    private async preview(input: DatabaseInput, caller: ActionCaller) {
        const { mutation, source, plan, visible, stamp, check, insertRows, metadata } = await this.preparePlan(input, caller)
        const { operation, table, columns } = mutation
        const { rows, digest } = await runMutation(source, this.storage.dataDir, { plan, visible }, check)
        check()
        if ("keys" in input && operation !== "insert") {
            // The write snapshot serializes SQLite bigint values as exact decimal strings.
            const keys = new Set(input.keys.map(String))
            if (rows.length !== keys.size || rows.some(row => {
                const value = row[plan.key]
                return (typeof value !== "number" && typeof value !== "string") || !keys.delete(String(value))
            })) throw new ServiceError("conflict", "所选记录已变化或超出授权范围，请重新选择。")
        }
        const values = mutation.rows.map(row => Object.fromEntries(columns.map((name, index) => [name, row[index]!])) as ChangeRow)
        const changes = operation === "insert" ? values.map(after => ({ before: null, after }))
            : rows.map(before => ({ before, after: operation === "delete" ? null : { ...before, ...values[0] } }))
        const count = changes.length
        if (!count) throw new ServiceError("invalid_input", "授权范围内没有符合条件的记录。")
        // Never issue a ticket if its complete impact cannot be displayed.
        if (Buffer.byteLength(JSON.stringify(changes)) > 256000 || !databasePreviewSchema.shape.changes.safeParse(changes).success) {
            throw new ServiceError("invalid_input", "记录过大或包含无法预览的值，不能授权本次写入。")
        }
        const highRisk = count > 1 || (operation !== "insert" && !mutation.conditions.length)
        const ticket = this.ledger.issue({ input, stamp, table, operation, digest, count, highRisk, insertRows }, caller.session, check, metadata)
        return databasePreviewSchema.parse({ ...ticket, datasourceId: source.id, source: source.name, table, operation, changes, count })
    }

    status(executionId: string, caller: ActionCaller) {
        caller.assertCurrent()
        return this.ledger.status(executionId, caller.session)
    }

    history(id: string, caller: ActionCaller) {
        caller.assertCurrent()
        const saved = this.workspace(id)
        const bound = new Set(workspaceSourceIds(saved.document))
        const records = this.ledger.history(id, (source, revision) => bound.has(source) && this.sources.isScopeCurrent(source, revision))
        caller.assertCurrent()
        if (this.revision(id) !== saved.revision) throw new ServiceError("conflict", "工作台已变化，请重新查看操作记录。")
        return records
    }

    cancel(input: Pick<DatabaseApproval, "executionId" | "token">, caller: ActionCaller) {
        caller.assertCurrent()
        const { intent } = this.ledger.claim({ ...input, confirmed: true }, caller.session, true)
        if (caller.progress) caller.progress.workspaceId = intent.input.workspace?.id
        return this.status(input.executionId, caller)
    }

    async execute(approval: DatabaseApproval, caller: ActionCaller) {
        caller.assertCurrent()
        const { executionId } = approval
        const { intent, expiresAt } = this.ledger.claim(approval, caller.session)
        if (caller.progress) caller.progress.workspaceId = intent.input.workspace?.id
        const id = intent.input.datasourceId
        let dispatched = false
        let locked = false
        try {
            if (this.active.has(id)) throw new ServiceError("conflict", "该数据源正在写入，请稍后重新预览。")
            this.active.add(id)
            locked = true
            const work = await this.preparePlan(intent.input, caller)
            const check = () => {
                this.ledger.assertExecuting(executionId)
                work.check()
                if (intent.stamp !== work.stamp || Date.now() >= expiresAt) unavailableWrite()
            }
            check()
            dispatched = true
            if (caller.progress) caller.progress.dispatched = true
            await runMutation(work.source, this.storage.dataDir, {
                plan: work.plan, visible: work.visible, approval: { count: intent.count, digest: intent.digest },
            }, check)
        } catch (error) {
            const uncertain = dispatched && !(error instanceof ServiceError)
            this.ledger.transition(executionId, "executing", uncertain ? "unknown" : "failed")
            if (caller.progress) caller.progress.dispatched = uncertain
            if (!uncertain) throw error
            return this.status(executionId, caller)
        } finally {
            if (locked) this.active.delete(id)
        }
        this.ledger.transition(executionId, "executing", "succeeded")
        return this.status(executionId, caller)
    }
}
