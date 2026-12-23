import { rangeLabel } from "../../shared/calendar-days.js"
import { WORKSPACE_DOCUMENT_VERSION } from "../../shared/schemas/workspace.js"
import { timeRangeSchema } from "../../shared/schemas/time-range.js"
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

function columnFields(columns: unknown) {
    if (Array.isArray(columns) && columns.length && columns.every(c => object(c) && typeof c.field === "string")) {
        return columns.map(c => c.field)
    }
}

const titles = new Map([["table", "记录列表"], ["count", "记录总数"], ["chart", "统计图表"], ["metric", "统计指标"], ["detail", "记录详情"]])

// Resolve only omissions on a new, read-only proposal. Never edit a saved binding,
// an explicit invalid value, an action, or a filter to make a document pass.
function creationDefaults(doc: Args) {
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
}

function observedMeasure(measure: Args, observed: ReadonlySet<string>) {
    return measure.fn === "countRows" ? measure.field === "*" : typeof measure.field === "string" && observed.has(measure.field)
}

// Fill only missing projections. Explicit aggregates and fields must pass unchanged.
function bindProjection(q: Args, bound: Args[], data: NonNullable<ReturnType<typeof evidence>>) {
    if ("groupBy" in q || "timeBucket" in q || "having" in q || q.distinct) return
    if (!("aggregates" in q)) {
        if ("fields" in q) return
        if (bound.every(c => c.type === "count")) {
            const column = data.columns.find(c => data.observed.has(c.name) && c.capabilities?.read !== false)
            if (column) q.fields = [column.name]
        } else if (bound.length === 1 && bound[0]?.type === "table") {
            const fields = columnFields(bound[0].columns)
            if (fields) q.fields = fields
        }
        return
    }
    if (!Array.isArray(q.aggregates) || q.aggregates.length !== 1 || q.orderBy) return
    const m: unknown = q.aggregates[0]
    if (!object(m) || typeof m.as !== "string" || !observedMeasure(m, data.observed)) return
    if (!("fields" in q) && bound.every(c => c.type === "metric")) q.fields = [m.as]
}

// New components may reuse a visible query. The original query and all
// existing components remain untouched, including their private filters.
function bindAdditions(candidate: Args, context: WorkspaceToolContext, operations: boolean) {
    const edits = operations && Array.isArray(candidate.operations) ? candidate.operations : []
    if (operations && edits.some(op => !object(op) || typeof op.type !== "string" ||
        !["component.add", "query.add", "layout.update"].includes(op.type))) return
    const queries: unknown = operations ? edits.filter(op => op.type === "query.add").map(op => op.query) : candidate.queries
    const cards: unknown = operations ? edits.filter(op => op.type === "component.add").map(op => op.component) : candidate.components
    if (!Array.isArray(queries) || !Array.isArray(cards) || "actions" in candidate || "apiActions" in candidate ||
        !queries.every(object) || !cards.every(object)) return
    const current = operations ? context.visibleQueries ?? [] : []
    const all: Args[] = [...queries, ...current]
    const ids = new Set(all.map(q => q.id))
    if (ids.size !== all.length) return
    for (const q of all) {
        if (typeof q.id !== "string" || q.sql || q.api || q.lookup || q.metricId) continue
        const bound = cards.filter(c => c.queryId === q.id)
        if (!bound.length) continue
        const isNew = queries.includes(q)
        if (isNew) bindDataset(q, context, "datasourceId", "table")
        const data = evidence(context, q.datasourceId, q.table)
        if (data && isNew) bindProjection(q, bound, data)
        for (const card of bound) {
            if (card.type !== "metric" || "field" in card || q.groupBy || q.timeBucket ||
                !Array.isArray(q.aggregates) || q.aggregates.length !== 1) continue
            const measure: unknown = q.aggregates[0]
            if (object(measure) && typeof measure.as === "string" && data &&
                observedMeasure(measure, data.observed) && Array.isArray(q.fields) && q.fields.length === 1 &&
                q.fields[0] === measure.as) card.field = measure.as
        }
    }
}

export function resolveToolDefaults(call: Call, context: WorkspaceToolContext): Call {
    const { tool } = call
    if (tool === "propose_workspace" && (call.args.mode === "create" || call.args.mode === "operations") && object(call.args.candidate)) {
        const candidate = structuredClone(call.args.candidate)
        if (call.args.mode === "create") creationDefaults(candidate)
        bindAdditions(candidate, context, call.args.mode === "operations")
        return { ...call, args: { ...call.args, candidate } }
    }
    if (tool !== "describe_dataset" && tool !== "get_business_rules" && tool !== "query_dataset") return call
    const args = structuredClone(call.args)
    bindDataset(args, context, "sourceId", "tableName")
    if (tool === "query_dataset") {
        if (!("mode" in args)) {
            if ("measure" in args) args.mode = "aggregate"
            else if (("fields" in args || "columns" in args) && !("groupBy" in args || "timeBucket" in args || "periods" in args)) args.mode = "rows"
        }
        if (args.mode === "rows" && !("fields" in args)) {
            const fields = columnFields(args.columns)
            if (fields) args.fields = fields
        }
    }
    return { ...call, args }
}
