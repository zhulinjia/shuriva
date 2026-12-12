import type { WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { WorkspaceSources } from "./runtime.js"
import { ServiceError } from "../errors.js"
import { readComponentResult } from "./query-result.js"
import type { QueryExecutionOptions } from "../datasources/contracts.js"
import type { WorkspaceStore } from "./store.js"

export function executeLegacyWorkspaceQuery(
    workspaces: Pick<WorkspaceStore, "requireWorkspace">, sources: Pick<WorkspaceSources, "execute">,
    id: string, queryId: string, signal?: AbortSignal,
) {
    const { document } = workspaces.requireWorkspace(id)
    if (document.version !== 1) {
        throw new ServiceError("invalid_input", "当前工作台需要按组件运行查询。", "workspace_component_required")
    }
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("not_found", "Query not found")
    return sources.execute(query, "rows", { signal })
}

function assertWorkspaceRevision(actual: number | undefined, expected: number): void {
    if (actual !== expected) {
        throw new ServiceError("conflict", "工作台版本已更新，请重新打开工作台后查询。", "workspace_revision_conflict")
    }
}

export async function executeSavedComponent(
    workspaces: Pick<WorkspaceStore, "requireWorkspace" | "revision">,
    sources: WorkspaceSources,
    id: string,
    revision: number,
    componentId: string,
    params?: WorkspaceRuntimeParams,
    options: QueryExecutionOptions = {},
) {
    const workspace = workspaces.requireWorkspace(id)
    assertWorkspaceRevision(workspace.revision, revision)
    const result = await readComponentResult(sources, workspace.document, componentId, params, options)
    assertWorkspaceRevision(workspaces.revision(id), revision)
    return result
}
