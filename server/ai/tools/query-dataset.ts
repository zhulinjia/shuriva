import { WORKSPACE_DOCUMENT_VERSION } from "../../../shared/schemas/workspace.js"
import { datasourceFieldType } from "../../datasources/field-capabilities.js"
import { queryDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

/** Build a single read-only candidate. No rows are read or sent back to the model. */
export const queryDataset = {
    name: "query_dataset",
    description: "用本轮核实的数据集和字段创建独立列表。只读接口仅支持 rows 和必要输出列，参数与排序由用户运行时设置。数据库还支持总笔数、分组计数和已确认的固定条件。未要求去重时保留重复行。不能探索字段值或向现有页面追加内容。queryCorrection 只允许补齐已选目标或修正标题。成功即完成本轮。",
    inputSchema: queryDatasetInputSchema,
    rawInput: true,
    execute(input, { getDataset, observedColumns, propose }) {
        const { sourceId, tableName, mode, fields, filters, groupBy, orderBy, limit, distinct, includeCount } = input
        const dataset = getDataset(sourceId, tableName)
        const observed = observedColumns?.(sourceId, tableName)
        if (!propose || !dataset || !observed?.size) {
            return { ok: false, code: "scope_restricted", message: "请先核实当前来源的表和字段。" }
        }
        const columns = dataset.columns.filter(({ name }) => observed.has(name))
        if (dataset.api) {
            if (mode !== "rows" || filters.length || orderBy || distinct || groupBy || includeCount || input.controls?.length) {
                const message = "接口只支持列表投影，参数、排序和分页由用户在运行时设置。"
                return { ok: false, code: "invalid_draft", message, issues: [
                    { code: "invalid_binding", path: ["queries", 0], message },
                ] }
            }
            if (!fields?.length || fields.some(key => !columns.some(c => c.name === key))) {
                return { ok: false, code: "scope_restricted", message: "请仅选择已核实的接口输出字段。" }
            }
        }
        const query = { id: "data", datasourceId: sourceId, table: tableName, filters, limit, orderBy }
        const title = input.title ?? (mode === "rows" ? "记录列表" : groupBy ? "分组统计" : "记录总数")
        const table = { type: "table", id: "list", title, queryId: query.id }
        const count = { type: "count", id: "total", title, queryId: query.id }
        const components = []
        let projection
        if (mode === "rows") {
            // Unseen and inaccessible fields are indistinguishable. Check before deriving a control type.
            if (input.controls?.some(({ field }) => !observed.has(field))) {
                const message = "筛选控件需要已核实的字段。"
                return { ok: false, code: "invalid_draft", message, issues: [
                    { code: "invalid_binding", path: ["queries", 0, "fields"], message },
                ] }
            }
            const controls = input.controls?.map(({ field, operator, label }, index) => {
                const column = columns.find(({ name }) => name === field)
                const valueType = column && datasourceFieldType(column.type, dataset.engine)
                return { id: "filter" + index, field, operator, label: label ?? field, valueType }
            })
            if (includeCount) {
                components.push({ ...count, title: "记录总数", pageFilters: controls?.length ? controls : undefined })
            }
            components.push({ ...table, ...(input.includeCount && controls?.length ? { pageFilters: controls } : { controls }), ...(input.columns && { columns: input.columns }) })
            projection = { fields, distinct }
        } else {
            if (groupBy) {
                // COUNT(column) only has row-count semantics when the source guarantees NOT NULL.
                const field = columns.find(({ nullable }) => nullable === false)?.name
                if (!field) {
                    const message = "已核实的字段中没有确定非空的列，无法准确统计每组行数。是否改为统计某个字段的非空值数量？"
                    return { ok: false, code: "invalid_draft", message, issues: [
                        { code: "unconfirmed_query_value", path: ["queries", 0, "aggregates", 0, "field"], message },
                    ] }
                }
                let as = "记录数"
                while (dataset.columns.some(({ name }) => name === as)) as += "_"
                projection = { fields: [...groupBy, as], groupBy, aggregates: [{ fn: "count", field, as }] }
                components.push(table)
            } else {
                // A count card executes a row count. Its required query projection is never shown.
                projection = { fields: [columns[0]?.name] }
                components.push(count)
            }
        }
        if ((distinct || groupBy) && orderBy && !projection.fields?.includes(orderBy.field)) {
            const message = "去重或分组后只能按结果列排序。"
            return { ok: false, code: "invalid_draft", message, issues: [
                { code: "invalid_binding", path: ["queries", 0, "orderBy", "field"], message },
            ] }
        }
        const candidate = { version: WORKSPACE_DOCUMENT_VERSION, title, queries: [{ ...query, ...projection }], components }
        const issues = propose({ mode: "create", presentation: "live", candidate })
        if (issues.length) return { ok: false, code: "invalid_draft", message: "查询校验未通过。", issues }
        return { ok: true, data: { accepted: true } }
    },
} satisfies WorkspaceToolDefinition<"query_dataset", typeof queryDatasetInputSchema, unknown>
