import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { apiContract } from "../schemas/step-parameters.js"
import { queryDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"

function identifiers(current?: WorkspaceDocument) {
    const used = new Set([
        ...current?.queries.map(q => q.id) ?? [],
        ...current?.components.flatMap(c => [c.id,
            ...("pageFilters" in c ? c.pageFilters?.map(f => f.id) ?? [] : []),
            ...("controls" in c ? c.controls?.map(f => f.id) ?? [] : []),
        ]) ?? [],
    ])
    return (base: string) => {
        let id = base
        for (let index = 2; used.has(id); index++) id = base + "_" + index
        used.add(id)
        return id
    }
}

export const queryDataset = {
    name: "query_dataset",
    description: "仅用于 REST 或 GraphQL 接口列表。按已核实的返回字段投影，参数、排序和分页由用户在运行时设置。数据库及文件查询使用原生 SQL。",
    inputSchema: queryDatasetInputSchema,
    forStep: apiContract,
    rawInput: "compact",
    execute(input, { getDataset, observedColumns, propose, appendTo }) {
        const { sourceId, tableName, fields, limit, columns, title = "记录列表" } = input
        const dataset = getDataset(sourceId, tableName)
        const observed = observedColumns?.(sourceId, tableName)
        if (!propose || !dataset?.api) return bindingIssue(["tableName"], "请核对该来源已授权的只读接口。", "dataset", true)
        const missing = fields.findIndex(name => !observed?.has(name))
        if (missing >= 0) return bindingIssue(["fields", missing], "请先查阅该接口的字段列表，按已核实的输出字段名投影。", "field", true)
        const unmatched = columns?.findIndex(column => !fields.includes(column.field))
        if (unmatched !== undefined && unmatched >= 0) {
            return bindingIssue(["columns", unmatched, "field"], "展示列必须引用 fields 中的输出字段。", "field")
        }
        const current = input.independent ? undefined : appendTo?.()
        const allocate = identifiers(current)
        const query = { id: allocate("data"), datasourceId: sourceId, table: tableName, fields, limit }
        const component = { type: "table", id: allocate("list"), title, queryId: query.id, columns }
        const issues = current ? propose({ mode: "operations", presentation: "live", candidate: { operations: [
            { type: "query.add", query }, { type: "component.add", component },
        ] } }) : propose({ mode: "create", presentation: "live", candidate: {
            version: WORKSPACE_DOCUMENT_VERSION, title, queries: [query], components: [component],
        } })
        if (issues.length) return { ok: false, code: "invalid_draft", message: "接口投影校验未通过。", issues }
        return { ok: true, data: { accepted: true } }
    },
} satisfies WorkspaceToolDefinition<"query_dataset", typeof queryDatasetInputSchema, unknown>
