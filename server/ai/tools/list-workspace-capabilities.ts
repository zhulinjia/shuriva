import { workspaceControlTypes } from "../../../shared/workspace-controls.js"
import { workspaceAggregateFunctions, workspaceFilterOperators } from "../../../shared/schemas/workspace-query.js"
import { listCapabilitiesInputSchema } from "../schemas/workspace-tool-input.js"
import { editCatalog, workspaceBlockCapabilities } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceToolDefinition } from "./types.js"

const capabilities = {
    query: {
        modes: ["rows", "distinct", "count", "grouped_aggregates"],
        operators: workspaceFilterOperators,
        features: [
            "field_projection", "fixed_filters", "sorting", "pagination", "groupBy", ...workspaceAggregateFunctions, "having", "timeBucket.day",
        ],
    },
    component: workspaceBlockCapabilities,
    interaction: {
        minimumDocumentVersion: 2,
        controls: workspaceControlTypes,
        rowDetail: "使用已投影的单列整数或文本主键打开同一数据源与同一张表的详情。",
    },
}

export const listWorkspaceCapabilities = {
    name: "list_workspace_capabilities",
    description: "查看所选数据源的可用操作、版本与限制，以及查询、组件和交互。可按 sourceId 和类别筛选。",
    inputSchema: listCapabilitiesInputSchema,
    execute({ category, sourceId }, { sources, recordAction, describeSql }) {
        const selected = sourceId ? sources.filter(({ id }) => id === sourceId) : sources
        if (sourceId && !selected.length) return { ok: false, code: "scope_restricted", message: "该数据源在本次可用范围之外。" }
        const actions = selected.flatMap((source) => source.actions ?? [])
        if (!category || category === "action") {
            for (const action of actions) recordAction?.(action)
        }
        const queries = actions.filter(({ id }) => id === "data.query")
        const lookup = queries.some(({ constraints }) => "lookup" in constraints && constraints.lookup)
        const modes = lookup ? [...capabilities.query.modes, "confirmed_lookup"] : capabilities.query.modes
        const available = {
            action: actions,
            query: queries.length ? { ...capabilities.query, modes, ...(describeSql && {
                sql: {
                    tools: ["validate_query", "propose_sql"], read: ["SELECT", "WITH", "INNER JOIN", "LEFT JOIN", "UNION", "CASE", "OVER"],
                    singleSource: true, mappedJoinsOnly: true, explicitColumns: true, maxLength: 8192,
                    proposalsOnly: queries.filter(q => q.engine !== "file").map(q => ({
                        sourceId: q.sourceId, operations: ["INSERT", "UPDATE", "DELETE"], approval: "每次预检后由用户确认，助手不能执行",
                    })),
                },
            }) } : undefined,
            component: capabilities.component,
            edit: editCatalog,
            interaction: actions.some(({ id }) => id === "data.relatedRows") ? {
                ...capabilities.interaction,
                rowsFrom: "子表用 {componentId,relationId} 绑定同源普通父表。父表输出完整单列主键，子表查询独占。选中父行后才取数。",
            } : capabilities.interaction,
        }
        return {
            ok: true,
            data: { versions: [1, 2], capabilities: category ? { [category]: available[category] } : available },
        }
    },
} satisfies WorkspaceToolDefinition<"list_workspace_capabilities", typeof listCapabilitiesInputSchema, unknown>
