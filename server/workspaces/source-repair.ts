import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { SOURCE_IMPACT_PAGE_SIZE, sourceImpactSchema, sourceRepairResultSchema, type SourceImpact, type SourceRepair } from "../../shared/schemas/source-repair.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import { assertDisplayChanges } from "./display-write.js"
import { inspectFields, mapFields } from "./field-repair.js"
import { validateWorkspaceForSave } from "./runtime.js"
import { assertWorkspaceRevision } from "./saved-queries.js"
import type { WorkspaceService } from "./service.js"
import type { WorkspaceStore } from "./store.js"
import { assertOrdinaryTransformWrite } from "./transform-policy.js"

type Actor = { session: string; assertCurrent(): void; signal: AbortSignal }
const lifetime = 120_000

function changed(): never {
    throw new ServiceError("conflict", "预览已失效，工作台、结构或权限可能已变化，请重新检查并预览。", "source_repair_changed")
}

export class SourceRepairs {
    readonly #secret = randomBytes(32)
    constructor(
        private readonly store: WorkspaceStore,
        private readonly sources: DatasourceService,
        private readonly catalog: ReadActionCatalog,
        private readonly workspaces: WorkspaceService,
    ) {}

    private async scope(id: string, actor: Actor) {
        actor.assertCurrent()
        actor.signal.throwIfAborted()
        const source = this.sources.getPublic(id)
        if (!source) throw new ServiceError("not_found", "数据源不存在。")
        const schema = await this.sources.describeCatalog(id, actor.signal)
        const check = () => {
            actor.assertCurrent()
            actor.signal.throwIfAborted()
            if (!this.sources.isScopeCurrent(id, schema.preferences.revision, schema.fileRevision)) changed()
        }
        check()
        return { engine: source.engine, schema, check }
    }

    async impact(id: string, cursor: number, actor: Actor) {
        const { engine, schema, check } = await this.scope(id, actor)
        const page = this.store.activePage(id, cursor, SOURCE_IMPACT_PAGE_SIZE + 1)
        const items: SourceImpact["items"] = []
        let bytes = 0
        for (const row of page.slice(0, SOURCE_IMPACT_PAGE_SIZE)) {
            const { document, revision } = this.store.requireWorkspace(row.id)
            const issues = inspectFields(document, id, schema, engine)
            const item = { workspaceId: row.id, title: document.title, revision, issues }
            bytes += Buffer.byteLength(JSON.stringify(item))
            if (bytes > DEFAULT_REQUEST_BODY_BYTES && items.length) break
            items.push(item)
        }
        check()
        const nextCursor = page.length > items.length ? page[items.length - 1]!.cursor : undefined
        return sourceImpactSchema.parse({ items, nextCursor })
    }

    async repair(id: string, input: SourceRepair, actor: Actor) {
        const { workspaceId, revision, mappings, confirm } = input
        const expires = confirm ? Number(confirm.split(".")[0]) : Date.now() + lifetime
        if (Date.now() >= expires) changed()
        const { engine, schema, check } = await this.scope(id, actor)
        if (isApiEngine(engine) || !schema.catalog?.complete) {
            throw new ServiceError("invalid_input", "仅支持修复已完整读取结构的数据库和文件来源。")
        }
        const version = schema.catalog.version
        const saved = this.store.requireWorkspace(workspaceId)
        assertWorkspaceRevision(saved.revision, revision)
        if (!workspaceSourceIds(saved.document).includes(id)) throw new ServiceError("forbidden", "此工作台没有绑定当前数据源。")
        // Stateless confirmation, local to this process and this authenticated session.
        const stamp = JSON.stringify([actor.session, expires, workspaceId, revision, id, engine,
            schema.preferences.revision, schema.fileRevision, version, schema.catalog.baseline, mappings])
        const token = expires + "." + createHmac("sha256", this.#secret).update(stamp).digest("hex")
        if (confirm && !timingSafeEqual(Buffer.from(confirm), Buffer.from(token))) changed()
        const { document, changes } = mapFields(saved.document, id, schema, engine, mappings)
        const preview = sourceRepairResultSchema.parse({ changes, revision, confirm: token })
        if (Buffer.byteLength(JSON.stringify(document)) > DEFAULT_REQUEST_BODY_BYTES) {
            throw new ServiceError("invalid_input", "修复后的工作台超过了文档大小限制。")
        }
        const verify = (catalogVersion: (id: string) => string | undefined) => {
            check()
            assertWorkspaceRevision(this.store.revision(workspaceId), revision)
            if (Date.now() >= expires || catalogVersion(id) !== version) changed()
        }
        if (!confirm) {
            assertOrdinaryTransformWrite(saved.document, document, true)
            assertDisplayChanges(saved.document, document)
            const verified = await validateWorkspaceForSave(this.sources, document, this.catalog, saved.document)
            verify(verified.catalogVersion)
            this.sources.assertBindings(verified.datasourceIds, verified.revisions)
            return preview
        }
        // The normal commit revalidates script/display bindings, revisions, grants and history in its write transaction.
        const result = await this.workspaces.update(workspaceId, revision, document, verify, undefined, true)
        return sourceRepairResultSchema.parse({ changes, revision: result.revision })
    }
}
