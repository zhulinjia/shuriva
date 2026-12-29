import { rangeLabel } from "../../shared/calendar-days.js"
import { workspaceLimits } from "../../shared/workspace-limits.js"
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
        !Array.isArray(queries) || !queries.length || queries.length > workspaceLimits.queries || !queries.every(object) ||
        !Array.isArray(components) || !components.length || components.length > workspaceLimits.components || !components.every(object) ||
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

export function resolveToolDefaults(call: Call, context: WorkspaceToolContext): Call {
    const { tool } = call
    if (tool === "propose_workspace" && (call.args.mode === "create" || call.args.mode === "operations") && object(call.args.candidate)) {
        const candidate = structuredClone(call.args.candidate)
        if (call.args.mode === "create") creationDefaults(candidate)
        const queries = call.args.mode === "create" ? candidate.queries : Array.isArray(candidate.operations)
            ? candidate.operations.flatMap(op => object(op) && (op.type === "query.add" || op.type === "query.replace") ? [op.query] : [])
            : undefined
        const { sourceId } = datasetDefaults(context)
        if (sourceId && Array.isArray(queries)) for (const query of queries) {
            if (object(query) && "sql" in query && !("datasourceId" in query)) query.datasourceId = sourceId
        }
        return { ...call, args: { ...call.args, candidate } }
    }
    if (tool === "propose_sql" || tool === "validate_query") {
        const { sourceId } = datasetDefaults(context)
        return !("sourceId" in call.args) && sourceId ? { ...call, args: { ...call.args, sourceId } } : call
    }
    if (tool !== "describe_dataset" && tool !== "query_dataset") return call
    const args = structuredClone(call.args)
    bindDataset(args, context, "sourceId", "tableName")
    if (tool === "query_dataset" && !("fields" in args)) {
        const fields = columnFields(args.columns)
        if (fields) args.fields = fields
    }
    return { ...call, args }
}
