import { pageResult, readComponentResult } from "./query-result.js"
import type { QueryExecutionOptions } from "../datasources/contracts.js"
import type { CreateOperation } from "../create-operation.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { ParsedWorkspacePreview } from "../../shared/schemas/workspace-requests.js"
import { hasCountDisplay } from "../../shared/count-displays/registry.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { DatasourceService } from "../datasources/service.js"
import { validateWorkspaceForSave, type WorkspaceSources } from "./runtime.js"
import { executeLegacyWorkspaceQuery, executeSavedComponent } from "./saved-queries.js"
import type { WorkspaceStore } from "./store.js"

type WorkspacePersistence = Pick<WorkspaceStore, "get" | "create" | "update" | "write" | "list" | "summaries" | "requireWorkspace" | "revision" | "remove">
type WorkspaceDataAccess = WorkspaceSources & Pick<DatasourceService, "assertBindings">

export class WorkspaceService {
    readonly #store: WorkspacePersistence
    readonly #sources: WorkspaceDataAccess

    constructor(store: WorkspacePersistence, sources: WorkspaceDataAccess) {
        this.#store = store
        this.#sources = sources
    }

    list() { return this.#store.list() }

    summaries() { return this.#store.summaries() }

    requireWorkspace(id: string) { return this.#store.requireWorkspace(id) }

    remove(id: string, revision: number) { this.#store.remove(id, revision) }

    async create(document: WorkspaceDocument, operation?: CreateOperation) {
        const { datasourceIds, fileRevisions } = await validateWorkspaceForSave(this.#sources, document)
        return this.#store.write(() => {
            const prior = operation?.replay<StoredWorkspace>()
            if (prior) return prior
            this.#sources.assertBindings(datasourceIds, fileRevisions)
            const created = this.#store.create(document)
            return operation?.complete(created) ?? created
        })
    }

    async update(id: string, revision: number, document: WorkspaceDocument) {
        const { datasourceIds, fileRevisions } = await validateWorkspaceForSave(this.#sources, document, this.#store.get(id)?.document)
        return this.#store.write(() => {
            const previous = this.#store.get(id)
            const missing = previous?.document.components.find((item) => item.type === "count" && item.display && !hasCountDisplay(item.display.type))
            if (missing?.type === "count") {
                throw new ServiceError("conflict", `请恢复计数展示扩展 ${missing.display?.type} 后再修改此工作台。`, "workspace_missing_display")
            }
            this.#sources.assertBindings(datasourceIds, fileRevisions)
            return this.#store.update(id, revision, document)
        })
    }

    async previewResult(input: ParsedWorkspacePreview, options: QueryExecutionOptions = {}) {
        if ("document" in input) return readComponentResult(this.#sources, input.document, input.componentId, input.params, options)
        return pageResult(await this.#sources.execute(input, "rows", options), options.pageInfo ? input.limit : undefined)
    }

    async preview(input: ParsedWorkspacePreview) {
        return (await this.previewResult(input)).rows
    }

    legacyQuery(id: string, queryId: string, signal?: AbortSignal) {
        return executeLegacyWorkspaceQuery(this.#store, this.#sources, id, queryId, signal)
    }

    queryResult(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams, options?: QueryExecutionOptions) {
        return executeSavedComponent(this.#store, this.#sources, id, revision, componentId, params, options)
    }

    async query(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams) {
        return (await this.queryResult(id, revision, componentId, params)).rows
    }
}
