import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import { assertReadEnabled } from "./bindings.js"
import { assertTransformProtocol } from "./transform-policy.js"
import { SharedReads } from "./shared-reads.js"
import type { ActionTarget, ComponentReadOptions, WorkspaceSources } from "./runtime.js"
import { ServiceError } from "../errors.js"
import { readComponentResult } from "./query-result.js"
import type { WorkspaceStore } from "./store.js"

export async function executeLegacyWorkspaceQuery(
    workspaces: SavedStore, sources: Pick<WorkspaceSources, "execute">, catalog: ReadActionCatalog,
    id: string, queryId: string, signal?: AbortSignal,
) {
    assertReadEnabled(catalog)
    const { document, revision } = workspaces.requireWorkspace(id)
    if (document.version !== 1) {
        throw new ServiceError("invalid_input", "当前工作台需要按组件运行查询。", "workspace_component_required")
    }
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("not_found", "Query not found")
    // GET clients supply no revision. Pin the version observed at the start of this request.
    const rows = await sources.execute(query, "rows", { signal })
    assertReadEnabled(catalog)
    assertWorkspaceRevision(workspaces.revision(id), revision)
    return rows
}

export function assertWorkspaceRevision(actual: number | undefined, expected: number): void {
    if (actual !== expected) {
        throw new ServiceError("conflict", "工作台版本已更新，请重新打开工作台后查询。", "workspace_revision_conflict")
    }
}

export type SavedReadOptions = ComponentReadOptions & { sessionScope?: string; target?: ActionTarget; transformProtocol?: boolean }
type Batch = { document: WorkspaceDocument; sources: WorkspaceSources; readers: number }
type SavedStore = Pick<WorkspaceStore, "requireWorkspace" | "revision">

export class SavedQueries {
    readonly #batches = new Map<string, Batch>()
    readonly #store: SavedStore
    readonly #sources: WorkspaceSources
    readonly #catalog: ReadActionCatalog

    constructor(store: SavedStore, sources: WorkspaceSources, catalog = new ReadActionCatalog()) {
        this.#store = store
        this.#sources = sources
        this.#catalog = catalog
    }

    async run(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams, options: SavedReadOptions = {}) {
        const { sessionScope, target, transformProtocol, ...execution } = options
        execution.signal?.throwIfAborted()
        const key = sessionScope ? JSON.stringify([sessionScope, id, revision]) : undefined
        let batch = key ? this.#batches.get(key) : undefined
        if (batch) {
            assertWorkspaceRevision(this.#store.revision(id), revision)
        } else {
            const workspace = this.#store.requireWorkspace(id)
            assertWorkspaceRevision(workspace.revision, revision)
            batch = { document: workspace.document, sources: key ? new SharedReads(this.#sources) : this.#sources, readers: 0 }
            if (key) this.#batches.set(key, batch)
        }
        batch.readers++
        try {
            // Internal workflow reads consume the original rows. Check each HTTP
            // subscriber independently, even when another request opened the batch.
            if (transformProtocol !== undefined) assertTransformProtocol(batch.document, transformProtocol)
            const result = await readComponentResult(batch.sources, batch.document, componentId, params, execution, {
                kind: "saved", target, catalog: this.#catalog,
            })
            assertWorkspaceRevision(this.#store.revision(id), revision)
            return result
        } finally {
            if (--batch.readers === 0 && key) this.#batches.delete(key)
        }
    }
}
