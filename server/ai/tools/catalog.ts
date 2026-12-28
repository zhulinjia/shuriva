import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { updateTaskProgress } from "../task-delivery.js"
import { datasetDefaults } from "../tool-defaults.js"
import { describeDataset } from "./describe-dataset.js"
import { directoryTools } from "./directory-tools.js"
import { listApiActions } from "./list-api-actions.js"
import { listWorkspaceCapabilities } from "./list-workspace-capabilities.js"
import { queryDataset } from "./query-dataset.js"
import { proposeSql, validateQuery } from "./propose-sql.js"
import { describeWorkspace, proposeWorkspace } from "./workspace.js"
import type { ToolStep, WorkspaceToolContext } from "./types.js"

export type ToolScope = WorkspaceToolContext & {
    target?: ToolStep["target"]
    componentOnly?: boolean
    partialEdit?: boolean
}

// Resolve capabilities exclusively from server-owned scope. An edit plan or
// previous observation may refine parameters, but can never grant a tool.
export function toolCatalog(scope: ToolScope) {
    const { sources, describeWorkspace: workspace, componentOnly, standaloneOnly } = scope
    const target = scope.target ?? (workspace ? "edit" : "new")
    const readable = sources.filter(source => !source.actions || source.actions.some(action => action.id === "data.query"))
    const sqlSources = readable.filter(source => !source.engine || !isApiEngine(source.engine))
    const apiSources = readable.filter(source => source.engine && isApiEngine(source.engine))
    const sql = !componentOnly && target !== "count" && !!scope.describeSql && !!sqlSources.length
    const documents = !standaloneOnly && !!scope.propose
    const definitions = [
        listWorkspaceCapabilities,
        ...(documents && target === "new" && scope.apiActions?.some(action => action.ai) ? [listApiActions] : []),
        ...Object.values(directoryTools).filter(tool => tool.available(sources)),
        ...(sources.length ? [describeDataset] : []),
        ...(workspace ? [describeWorkspace] : []),
        ...(documents && !componentOnly && target !== "count" && scope.observedColumns && apiSources.length ? [queryDataset] : []),
        ...(documents ? [proposeWorkspace, updateTaskProgress] : []),
        ...(sql ? [validateQuery, proposeSql] : []),
    ]
    const defaults = datasetDefaults(scope)
    function step(evidence: ToolStep["evidence"], editPlan?: ToolStep["editPlan"]): ToolStep {
        return {
            target, evidence, editPlan, defaults, apiSources, sqlSources,
            componentOnly: !!componentOnly, standaloneOnly: !!standaloneOnly,
            partialEdit: !!scope.partialEdit, append: !!scope.appendTo?.(),
        }
    }
    return { definitions, step }
}
