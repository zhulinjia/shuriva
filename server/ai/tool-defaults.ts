import { rangeLabel } from "../../shared/calendar-days.js"
import { WORKSPACE_DOCUMENT_VERSION } from "../../shared/schemas/workspace.js"
import { timeRangeSchema } from "../../shared/schemas/time-range.js"
import { isDateTime } from "../datasources/query-binding.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { WorkspaceToolContext } from "./tools/types.js"

type Call = Extract<ModelStep, { kind: "call" }>
type Args = Call["args"]

function object(value: unknown): value is Args {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

export function datasetDefaults({ sources, selectedSourceId }: WorkspaceToolContext) {
    const source = sources.find(item => item.id === selectedSourceId)
    return { sourceId: source?.id, tableName: source?.tables.length === 1 ? source.tables[0]?.name : undefined }
}

function bindDataset(args: Args, context: WorkspaceToolContext, sourceKey: string, tableKey: string) {
    const { sourceId } = datasetDefaults(context)
    if (!(sourceKey in args) && sourceId) args[sourceKey] = sourceId
    const id = args[sourceKey]
    if (typeof id !== "string") return
    if (!(tableKey in args)) {
        const tables = context.sources.find(source => source.id === id)?.tables
        if (tables?.length === 1) args[tableKey] = tables[0]!.name
    }
}

function evidence(context: WorkspaceToolContext, id: unknown, name: unknown) {
    if (typeof id !== "string" || typeof name !== "string") return
    const observed = context.observedColumns?.(id, name)
    if (!observed?.size) return
    const dataset = context.getDataset(id, name)
    if (!dataset || dataset.api) return
    return { columns: dataset.columns, observed }
}

function bindPeriod(input: unknown, data: ReturnType<typeof evidence>) {
    if (!object(input) || "field" in input || !data) return
    // A second date may be on a metadata page the model has yet to read.
    const dates = data.columns.filter(c => isDateTime(c.type) && c.capabilities?.filter !== false)
    if (dates.length === 1 && data.observed.has(dates[0]!.name)) input.field = dates[0]!.name
}

function columnFields(columns: unknown) {
    if (Array.isArray(columns) && columns.length && columns.every(c => object(c) && typeof c.field === "string")) {
        return columns.map(c => c.field)
    }
}

const titles = new Map([["table", "记录列表"], ["count", "记录总数"], ["chart", "统计图表"], ["metric", "统计指标"], ["detail", "记录详情"]])

// Resolve only omissions on a new, read-only proposal. Never edit a saved binding,
// an explicit invalid value, an action, or a filter to make a document pass.
function creationDefaults(doc: Args, context: WorkspaceToolContext) {
    const { queries, components } = doc
    if (doc.version !== WORKSPACE_DOCUMENT_VERSION || "actions" in doc || "apiActions" in doc ||
        !Array.isArray(queries) || !queries.length || queries.length > 20 || !queries.every(object) ||
        !Array.isArray(components) || !components.length || components.length > 40 || !components.every(object) ||
        components.some(c => "form" in c || "rowsFrom" in c || "rowFrom" in c || "subview" in c)) return
    const only = queries.length === 1 ? queries[0] : undefined
    if (only && !("id" in only) && !components.some(c => "queryId" in c)) only.id = "data"
    const ids = new Set(components.map(c => c.id))
    let next = 1
    for (const component of components) {
        const title = typeof component.type === "string" && titles.get(component.type)
        if (!title) continue
        if (!("id" in component)) {
            while (ids.has("block_" + next)) next++
            component.id = "block_" + next++
        }
        if (!("queryId" in component) && typeof only?.id === "string") component.queryId = only.id
        if (!("title" in component)) {
            const range = object(component.period) && timeRangeSchema.safeParse(component.period.range).data
            component.title = range && range.type !== "fixed" ? rangeLabel(range) : title
        }
    }
    if (!("title" in doc)) doc.title = components.length === 1 && typeof components[0]?.title === "string" ? components[0].title : "数据概览"
    for (const query of queries) {
        if (typeof query.id !== "string" || "sql" in query || "api" in query || "lookup" in query || "metricId" in query) continue
        bindDataset(query, context, "datasourceId", "table")
        const data = evidence(context, query.datasourceId, query.table)
        const bound = components.filter(c => c.queryId === query.id)
        for (const c of bound) bindPeriod(c.period, data)
        if (!data || !bound.length || "fields" in query || "groupBy" in query || "aggregates" in query || query.distinct) continue
        if (bound.every(c => c.type === "count")) {
            const column = data.columns.find(c => data.observed.has(c.name) && c.capabilities?.read !== false)
            if (column) query.fields = [column.name]
        } else if (bound.length === 1 && bound[0]?.type === "table") {
            const fields = columnFields(bound[0].columns)
            if (fields) query.fields = fields
        }
    }
}

// Run before read deduplication, destination checks and validation, never on a replay.
export function resolveToolDefaults(call: Call, context: WorkspaceToolContext): Call {
    const { tool } = call
    if (tool === "propose_workspace" && call.args.mode === "create" && object(call.args.candidate)) {
        const candidate = structuredClone(call.args.candidate)
        creationDefaults(candidate, context)
        return { ...call, args: { ...call.args, candidate } }
    }
    if (tool !== "describe_dataset" && tool !== "get_business_rules" && tool !== "query_dataset") return call
    const args = structuredClone(call.args)
    bindDataset(args, context, "sourceId", "tableName")
    if (tool === "query_dataset") {
        if (!("mode" in args)) {
            if ("periods" in args || "groupBy" in args || "timeBucket" in args) args.mode = "count"
            else if ("fields" in args || "columns" in args) args.mode = "rows"
        }
        if (args.mode === "rows" && !("fields" in args)) {
            const fields = columnFields(args.columns)
            if (fields) args.fields = fields
        }
        if (args.period || args.periods || args.timeBucket) {
            const data = evidence(context, args.sourceId, args.tableName)
            bindPeriod(args.period, data)
            bindPeriod(args.periods, data)
            if (object(args.timeBucket) && !("field" in args.timeBucket) && object(args.period) && "field" in args.period) {
                args.timeBucket.field = args.period.field
            }
            bindPeriod(args.timeBucket, data)
        }
    }
    return { ...call, args }
}
