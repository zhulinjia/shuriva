import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { datasetParameters, periodTitle, queryDatasetInputSchema, taskParameters } from "../schemas/workspace-tool-input.js"
import type { z } from "zod"
import type { WorkspaceToolDataset, WorkspaceToolDefinition, WorkspaceToolResult } from "./types.js"
import { dataAddition } from "../workspace-task.js"
import { aggregateOutput } from "../../datasources/query-binding.js"
import { ServiceError } from "../../errors.js"

// Allocate only inside the selected document. A linked pair of views owns a
// fresh filter namespace, even when a previous task created the same pair.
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

function validateReferences(input: z.output<typeof queryDatasetInputSchema>, dataset: WorkspaceToolDataset,
    observed: ReadonlySet<string>): Extract<WorkspaceToolResult<never>, { ok: false }> | undefined {
    const { fields, groupBy, filters } = input
    // Diagnose the model's original property before the compiler replaces
    // it with internal aliases / component IDs. Unseen fields are opaque.
    const references: [string, (string | number)[]][] = []
    fields?.forEach((field, i) => references.push([field, ["fields", i]]))
    input.controls?.forEach(({ field }, i) => references.push([field, ["controls", i, "field"]]))
    filters.forEach(({ field }, i) => references.push([field, ["filters", i, "field"]]))
    groupBy?.forEach((field, i) => references.push([field, ["groupBy", i]]))
    if (input.measure) references.push([input.measure.field, ["measure", "field"]])
    if (input.orderBy && "field" in input.orderBy) references.push([input.orderBy.field, ["orderBy", "field"]])
    if (input.timeBucket) references.push([input.timeBucket.field, ["timeBucket", "field"]])
    if (input.period) references.push([input.period.field, ["period", "field"]])
    if (input.periods) references.push([input.periods.field, ["periods", "field"]])
    const missing = references.filter(([field]) => !observed.has(field))
    if (missing.length) {
        const message = "请仅引用本轮核实的字段。"
        return { ok: false, code: "invalid_draft", message, issues: missing.map(([, path]) =>
            ({ code: "invalid_binding" as const, path, message })) }
    }
    const metric = input.measure
    const metricColumn = metric && dataset.columns.find(c => c.name === metric.field)
    if (metric && metricColumn) {
        try {
            aggregateOutput(metric.fn, metricColumn, dataset.engine)
        } catch (error) {
            if (!(error instanceof ServiceError) || error.reason !== "workspace_invalid_params") throw error
            return { ok: false, code: "invalid_draft", message: error.message, issues: [
                { code: "invalid_binding", path: ["measure", "field"], message: error.message },
            ] }
        }
    }
}

/** Compile the same authorized read intent for previews, standalone reads and edits. */
export const queryDataset = {
    name: "query_dataset",
    description: "单表新建、独立查询或追加。rows 展示字段与控件，count 统计行数（含空值行），aggregate 指定 measure，分组可指定 chart。单段用 period，多段同口径用 periods.field 和 periods.ranges。固定日期按日使用 YYYY-MM-DD，动态区间用 calendar 或 rolling。接口仅 rows。",
    inputSchema: queryDatasetInputSchema,
    parametersForStep: ({ defaults, editPlan }) => datasetParameters(taskParameters(dataAddition(editPlan)?.outputs), defaults),
    rawInput: { compact: true },
    execute(input, { getDataset, observedColumns, propose, appendTo }) {
        const { sourceId, tableName, mode, fields, filters, groupBy, limit, distinct, includeCount } = input
        const dataset = getDataset(sourceId, tableName)
        const observed = observedColumns?.(sourceId, tableName)
        if (!propose || !dataset || !observed?.size) {
            return { ok: false, code: "scope_restricted", message: "请先核实当前来源的表和字段。" }
        }
        const columns = dataset.columns.filter(({ name }) => observed.has(name))
        const failure = validateReferences(input, dataset, observed)
        if (failure) return failure
        if (dataset.api) {
            if (mode !== "rows" || input.period || filters.length || input.orderBy || distinct || groupBy || input.timeBucket || includeCount || input.controls?.length) {
                const message = "接口只支持列表投影，参数、排序和分页由用户在运行时设置。"
                return { ok: false, code: "invalid_draft", message, issues: [
                    { code: "invalid_binding", path: ["queries", 0], message },
                ] }
            }
            if (!fields?.length || fields.some(key => !columns.some(c => c.name === key))) {
                return { ok: false, code: "scope_restricted", message: "请仅选择已核实的接口输出字段。" }
            }
        }
        const current = appendTo?.()
        const allocate = identifiers(current)
        let alias = input.measure ? "统计值" : "记录数"
        while (dataset.columns.some(({ name }) => name === alias)) alias += "_"
        const sort = input.orderBy
        const orderBy = sort && ("target" in sort ? { field: alias, direction: sort.direction } : sort)
        const query = { id: allocate("data"), datasourceId: sourceId, table: tableName, filters, limit, orderBy }
        const title = input.title ?? (mode === "rows" ? "记录列表" : groupBy || input.timeBucket ? "分组统计" : input.measure ? "统计指标" : "记录总数")
        const table = { type: "table", id: allocate("list"), title, queryId: query.id, ...(input.period && { period: input.period }) }
        const count = { ...(input.measure ? { type: "metric", field: alias } : { type: "count" }), id: allocate("total"), title, queryId: query.id, ...(input.period && { period: input.period }) }
        const components = []
        let projection
        if (sort && "target" in sort && !(groupBy?.length || input.timeBucket)) {
            const message = "按度量排序需要分组。"
            return { ok: false, code: "invalid_draft", message, issues: [{ code: "invalid_binding", path: ["orderBy"], message }] }
        }
        if (mode === "rows") {
            // Count and list intentionally share these page filters.
            const controls = input.controls?.map((control, index) => ({ ...control, id: allocate("filter" + index) }))
            if (includeCount) {
                components.push({ ...count, title: "记录总数", pageFilters: controls?.length ? controls : undefined })
            }
            components.push({ ...table, ...(input.includeCount && controls?.length ? { pageFilters: controls } : { controls }), ...(input.columns && { columns: input.columns }) })
            projection = { fields, distinct }
        } else {
            if (groupBy || input.timeBucket) {
                const as = alias
                const measure = input.measure ? { ...input.measure, as } : { fn: "countRows", field: "*", as }
                const dimensions = [...groupBy ?? []]
                const timeBucket = input.timeBucket && { ...input.timeBucket, as: "时段" }
                if (timeBucket) {
                    const names = new Set(dataset.columns.map(column => column.name))
                    while (names.has(timeBucket.as)) timeBucket.as += "_"
                    dimensions.unshift(timeBucket.as)
                    const column = columns.find(c => c.name === timeBucket.field)
                    if ((!orderBy && column?.capabilities?.sort !== false) || orderBy?.field === timeBucket.field) {
                        query.orderBy = { field: timeBucket.as, direction: orderBy?.direction ?? "asc" }
                    }
                }
                projection = { fields: [...dimensions, as], groupBy: dimensions, timeBucket, aggregates: [measure] }
                components.push(input.chart ? { ...table, type: "chart", chartType: input.chart, xField: dimensions[0], yField: as } : table)
            } else {
                // A count card executes a row count. Its required query projection is never shown.
                if (input.measure) {
                    projection = { fields: [alias], aggregates: [{ ...input.measure, as: alias }] }
                } else {
                    const column = columns.find(c => c.capabilities?.read !== false)
                    if (!column) return { ok: false, code: "invalid_draft", message: "计数需要已核实的可读字段。",
                        issues: [{ code: "invalid_binding", path: ["queries", 0, "fields"], message: "计数需要已核实的可读字段。" }] }
                    projection = { fields: [column.name] }
                }
                if (input.periods) {
                    const { field, ranges } = input.periods
                    const width = ["full", "half", "third"][ranges.length - 1] ?? "quarter"
                    for (const [index, range] of ranges.entries()) {
                        components.push({ ...count, id: allocate("total_" + (index + 1)), period: { field, range },
                            title: periodTitle(input.title, range, index), layout: { width } })
                    }
                } else components.push(count)
            }
        }
        if ((distinct || groupBy || input.timeBucket) && query.orderBy && !projection.fields?.includes(query.orderBy.field)) {
            const message = "去重或分组后只能按结果列排序。"
            return { ok: false, code: "invalid_draft", message, issues: [
                { code: "invalid_binding", path: ["orderBy"], message },
            ] }
        }
        const candidate = { version: WORKSPACE_DOCUMENT_VERSION, title, queries: [{ ...query, ...projection }], components }
        const issues = current ? propose({ mode: "operations", presentation: "live", candidate: { operations: [
            { type: "query.add", query: candidate.queries[0] },
            ...components.map(component => ({ type: "component.add", component })),
        ] } }) : propose({ mode: "create", presentation: "live", candidate })
        if (issues.length) return { ok: false, code: "invalid_draft", message: "查询校验未通过。", issues }
        return { ok: true, data: { accepted: true } }
    },
} satisfies WorkspaceToolDefinition<"query_dataset", typeof queryDatasetInputSchema, unknown>
