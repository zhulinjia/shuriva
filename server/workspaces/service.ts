import { isDeepStrictEqual } from "node:util"
import { versionLayout, versionParams } from "./version-preview.js"
import { assertReadEnabled } from "./bindings.js"
import { describeVersions } from "./versions.js"
import { pageResult, readComponentResult } from "./query-result.js"
import { changedActionBindings, triggerQuery } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import type { QueryExecutionOptions } from "../datasources/contracts.js"
import type { CreateOperation } from "../create-operation.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { ParsedWorkspacePreview, VersionPreviewRequest, VersionQueryRequest, WorkspaceHistoryRequest } from "../../shared/schemas/workspace-requests.js"
import { hasCountDisplay } from "../../shared/count-displays/registry.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { DatasourceService } from "../datasources/service.js"
import { previewRawQuery, validateWorkspaceForSave, type WorkspaceSources } from "./runtime.js"
import { assertWorkspaceRevision, executeLegacyWorkspaceQuery, SavedQueries, type SavedReadOptions } from "./saved-queries.js"
import type { HistoryStep } from "./history.js"
import type { WorkspaceStore } from "./store.js"

type WorkspacePersistence = Pick<WorkspaceStore, "create" | "update" | "write" | "list" | "summaries" | "requireWorkspace" | "revision" | "remove" | "history">
type WorkspaceDataAccess = WorkspaceSources & Pick<DatasourceService, "assertBindings" | "isScopeCurrent">

function reviewHistoryBindings(before: WorkspaceDocument, after: WorkspaceDocument) {
    const actionsChanged = changedActionBindings(after, before).length || changedActionBindings(before, after).length
    const relations = (doc: WorkspaceDocument) => doc.version === 2
        ? doc.components.flatMap((item) => item.type === "table" && item.rowsFrom ? [[item.id, item.rowsFrom]] : [])
        : []
    const relationsChanged = JSON.stringify(relations(before)) !== JSON.stringify(relations(after))
    if (!actionsChanged && !relationsChanged) return
    const scope = actionsChanged && relationsChanged ? "操作绑定和表格关联" : actionsChanged ? "操作绑定" : "表格关联"
    throw new ServiceError("conflict", `此次恢复会更改工作台的${scope}。`, "workspace_history_review")
}

export class WorkspaceService {
    readonly #store: WorkspacePersistence
    readonly #sources: WorkspaceDataAccess
    readonly #reads: SavedQueries
    readonly #catalog: ReadActionCatalog

    constructor(store: WorkspacePersistence, sources: WorkspaceDataAccess, catalog = new ReadActionCatalog(),
        private readonly ledger?: { assertMutable(id: string): void }) {
        this.#store = store
        this.#sources = sources
        this.#catalog = catalog
        this.#reads = new SavedQueries(store, sources, catalog)
    }

    withActionAvailability(saved: StoredWorkspace): StoredWorkspace {
        const { document } = saved
        if (document.version !== 2 || !document.actions?.length) return saved
        const enabledActionIds = document.actions.flatMap((action) => {
            try {
                this.#catalog.authorize(triggerQuery(document, action), action)
                return [action.id]
            } catch {
                return []
            }
        })
        return { ...saved, enabledActionIds }
    }

    list() { return this.#store.list().map((saved) => this.withActionAvailability(saved)) }

    summaries() { return this.#store.summaries() }

    requireWorkspace(id: string) {
        return this.withActionAvailability(this.#store.history.withStatus(this.#store.requireWorkspace(id)))
    }

    versions(id: string) {
        const current = this.#store.requireWorkspace(id)
        const history = this.#store.history.snapshots(id)
        const result = describeVersions(current, history, (sourceId) => !!this.#sources.getPublic(sourceId))
        this.assertRevision(id, current.revision)
        return result
    }

    private previewSnapshot(id: string, { revision, targetRevision }: VersionPreviewRequest) {
        assertReadEnabled(this.#catalog)
        const current = this.#store.requireWorkspace(id)
        assertWorkspaceRevision(current.revision, revision)
        const document = targetRevision === revision ? current.document : this.#store.history.select(id, targetRevision).document
        for (const sourceId of new Set(document.queries.map((query) => query.datasourceId))) {
            if (!this.#sources.getPublic(sourceId)) {
                throw new ServiceError("conflict", "此版本引用的数据源已移除。", "workspace_history_unavailable")
            }
        }
        return { document, baseline: current.document }
    }

    previewVersion(id: string, input: VersionPreviewRequest) {
        const { document } = this.previewSnapshot(id, input)
        this.assertRevision(id, input.revision)
        return versionLayout(document)
    }

    async queryVersion(id: string, input: VersionQueryRequest, options: QueryExecutionOptions) {
        const { document, baseline } = this.previewSnapshot(id, input)
        const params = versionParams(document, input.componentId, input.params)
        const result = await readComponentResult(this.#sources, document, input.componentId, params, options, {
            kind: "preview", baseline, catalog: this.#catalog,
        })
        this.assertRevision(id, input.revision)
        return result
    }

    assertRevision(id: string, revision: number) {
        assertWorkspaceRevision(this.#store.revision(id), revision)
    }

    remove(id: string, revision: number) {
        this.#store.write(() => {
            this.ledger?.assertMutable(id)
            this.#store.remove(id, revision)
        })
    }

    private checkGrants(document: WorkspaceDocument, previous?: WorkspaceDocument) {
        for (const { query, action } of changedActionBindings(document, previous)) {
            this.#catalog.authorize(query, action)
        }
    }

    async create(document: WorkspaceDocument, operation?: CreateOperation, assertCurrent?: () => void, initialDocument?: WorkspaceDocument) {
        const initial = initialDocument && await validateWorkspaceForSave(this.#sources, initialDocument, this.#catalog)
        const { datasourceIds, revisions } = await validateWorkspaceForSave(this.#sources, document, this.#catalog)
        return this.#store.write(() => {
            // The session may have been revoked while reading schema. Check under the same write lock as the receipt.
            assertCurrent?.()
            const prior = operation?.replay<StoredWorkspace>()
            if (prior) return prior
            this.#sources.assertBindings(datasourceIds, revisions)
            this.checkGrants(document)
            if (initial && initialDocument) {
                this.#sources.assertBindings(initial.datasourceIds, initial.revisions)
                this.checkGrants(initialDocument)
            }
            const created = this.#store.create(document, initialDocument)
            return operation?.complete(created) ?? created
        })
    }

    async update(id: string, revision: number, change: WorkspaceDocument | WorkspaceHistoryRequest, assertCurrent?: () => void) {
        const baseline = this.#store.requireWorkspace(id)
        if (baseline.revision !== revision) {
            throw new ServiceError("conflict", "工作台已更新，请读取当前版本。", "workspace_revision_conflict")
        }
        let step: HistoryStep | undefined
        let document: WorkspaceDocument
        if ("history" in change) {
            step = change.history === "restore"
                ? this.#store.history.select(id, change.targetRevision)
                : this.#store.history.next(id, change.history)
            document = step.document
            if (step.direction === "restore" && isDeepStrictEqual(document, baseline.document)) {
                throw new ServiceError("conflict", "此版本与当前工作台内容相同。", "workspace_history_unchanged")
            }
            if (!change.confirmBindings) reviewHistoryBindings(baseline.document, document)
        } else document = change
        const { datasourceIds, revisions } = await validateWorkspaceForSave(this.#sources, document, this.#catalog, baseline.document)
        return this.#store.write(() => {
            assertCurrent?.()
            this.ledger?.assertMutable(id)
            this.checkGrants(document, baseline.document)
            this.assertRevision(id, revision)
            const missing = baseline.document.components.find((item) => item.type === "count" && item.display && !hasCountDisplay(item.display.type))
            if (missing?.type === "count") {
                throw new ServiceError("conflict", `请恢复计数展示扩展 ${missing.display?.type} 后再修改此工作台。`, "workspace_missing_display")
            }
            this.#sources.assertBindings(datasourceIds, revisions)
            return this.#store.update(id, revision, document, step)
        })
    }

    async previewResult(input: ParsedWorkspacePreview, options: QueryExecutionOptions = {}) {
        if (!("document" in input)) {
            return pageResult(await previewRawQuery(this.#sources, input, options, this.#catalog), options.pageInfo ? input.limit : undefined)
        }
        const { baseline, document, componentId, params } = input
        const saved = baseline && this.#store.requireWorkspace(baseline.id)
        if (baseline) assertWorkspaceRevision(saved?.revision, baseline.revision)
        const result = await readComponentResult(this.#sources, document, componentId, params, options, {
            kind: "preview", baseline: saved?.document, catalog: this.#catalog,
        })
        if (baseline) assertWorkspaceRevision(this.#store.revision(baseline.id), baseline.revision)
        return result
    }

    async preview(input: ParsedWorkspacePreview) {
        return (await this.previewResult(input)).rows
    }

    legacyQuery(id: string, queryId: string, signal?: AbortSignal) {
        return executeLegacyWorkspaceQuery(this.#store, this.#sources, this.#catalog, id, queryId, signal)
    }

    queryResult(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams, options?: SavedReadOptions) {
        return this.#reads.run(id, revision, componentId, params, options)
    }

    async query(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams) {
        return (await this.queryResult(id, revision, componentId, params)).rows
    }
}
