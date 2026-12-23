import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { workspaceControlTypes } from "../../../shared/workspace-controls.js"
import { chartTimeUnits, workspaceAggregateFunctions, workspaceFilterOperators } from "../../../shared/schemas/workspace-query.js"
import { listCapabilitiesInputSchema } from "../schemas/workspace-tool-input.js"
import { editCatalog, workspaceBlockCapabilities } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceToolDefinition } from "./types.js"

const capabilities = {
    query: {
        timeBucketUnits: chartTimeUnits,
        modes: ["rows", "distinct", "count", "grouped_aggregates"],
        operators: workspaceFilterOperators,
        matching: "单个标识符或完整值用 eq。contains 会额外命中前后还有字符的记录，仅适合明确的子串检索。",
        features: [
            "field_projection", "fixed_filters", "sorting", "pagination", "groupBy", ...workspaceAggregateFunctions, "countRows", "having", "timeBucket", "period", "count.periods",
        ],
    },
    component: workspaceBlockCapabilities,
    interaction: {
        controls: workspaceControlTypes,
        rowDetail: "使用已投影的单列整数或文本主键打开同一数据源与同一张表的详情。",
    },
}

export const listWorkspaceCapabilities = {
    name: "list_workspace_capabilities",
    description: "复杂组件、多表、关系或操作才需要。指定 category 获取对应能力。单表列表、搜索筛选、分组或多时段统计直接提交结构化查询。",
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
        const databases = queries.filter(q => !isApiEngine(q.engine))
        const insertSources = databases.filter(q => q.engine !== "file").map(q => q.sourceId)
        const interaction = {
            ...capabilities.interaction,
            ...(insertSources.length && { recordEntry: {
                sourceIds: insertSources,
                binding: "普通表的独占查询，fields 包含单列主键和录入字段。table.form 指定 keyField、fields、operations=['insert']。",
                standalone: "form 直接展示表单，button 点击后打开表单。只做新增，不读列表，不能附加联动、筛选、列展示或脚本。每次写入仍需授权和预检确认。",
            } }),
        }
        const api = queries.filter(q => isApiEngine(q.engine)).map(q => ({
            sourceId: q.sourceId, modes: ["rows"], features: ["field_projection"], parameters: "仅接口声明的输入",
        }))
        const relational = databases.length ? { ...capabilities.query, modes, ...(describeSql && {
                sql: {
                    read: ["SELECT", "WITH", "INNER JOIN", "LEFT JOIN", "UNION", "CASE", "OVER"],
                    singleSource: true, mappedJoinsOnly: true, explicitColumns: true, maxLength: 8192,
                    proposalsOnly: queries.filter(q => q.engine !== "file" && !isApiEngine(q.engine)).map(q => ({
                        sourceId: q.sourceId, operations: ["INSERT", "UPDATE", "DELETE"], approval: "每次预检后由用户确认，助手不能执行",
                    })),
                },
            }) } : undefined
        const available = {
            action: actions,
            query: api.length ? { api, ...(relational && { relational: { ...relational, sourceIds: databases.map(q => q.sourceId) } }) } : relational,
            component: capabilities.component,
            edit: editCatalog,
            interaction: actions.some(({ id }) => id === "data.relatedRows") ? {
                ...interaction,
                rowsFrom: "子表用 {componentId,relationId} 绑定同源普通父表。父表输出完整单列主键，子表查询独占。选中父行后才取数。",
            } : interaction,
        }
        return {
            ok: true,
            data: {
                capabilities: category ? { [category]: available[category] } : available,
                ...((!category || category === "action") && {
                    writePolicy: "每次业务写入都要先启用目标的操作权限，核对目标、参数和影响范围，预检后由用户单独授权。AI 仅能提议。操作结果未知时先核对，不能盲目重试。询问流程可直接据此说明，无需读取记录或生成操作。",
                }),
            },
        }
    },
} satisfies WorkspaceToolDefinition<"list_workspace_capabilities", typeof listCapabilitiesInputSchema, unknown>
