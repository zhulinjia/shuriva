import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { occupiesCell, type WorkspaceWidth } from "../../shared/workspace-layout.js"
import { applyOperations, type EditTarget } from "../workspaces/editing/operations.js"
import { isStructureOperation, workspaceOperationsSchema, type WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { retainViewConfig } from "./chart-config.js"
import type { EditPlan } from "./schemas/edit-plan.js"

function editTarget(operations: WorkspaceOperation[]): EditTarget | undefined {
    const first = operations[0]!
    if (first.type === "query.addFilter" && operations.every((op) => op.type === first.type && op.queryId === first.queryId)) {
        return { type: first.type, queryId: first.queryId }
    }
    // A standalone column edit retains its narrow target and, for appends, metadata evidence checks.
    if (first.type === "table.columns" && operations.length === 1) {
        return { type: first.type, componentId: first.componentId, appendFields: first.appendFields }
    }
    if (operations.every(isStructureOperation)) return { type: "structure", operations }
    if (operations.length !== 1) return
    switch (first.type) {
        case "workspace.rename":
            return { type: first.type }
        case "component.rename":
            return { type: first.type, componentId: first.componentId }
    }
}

// Only a fully visible first component can redundantly specify placement=start.
// Normalize the parsed copy for both execution and comparison across corrections.
function normalizePlacement(operations: WorkspaceOperation[], visible?: WorkspaceDocument | null) {
    const first = visible?.components.find(occupiesCell)?.id
    if (!first || operations.some((op) => op.type === "component.add" && op.component.id === first)) return
    for (const op of operations) {
        if (op.type === "component.add" && op.beforeId === first) delete op.beforeId
    }
}

// Placement controls order only. A batch using an already-authorized query
// replays against the visible document. Existing components remain read-only.
function placeSharedViews(current: WorkspaceDocument, operations: WorkspaceOperation[], placement: "start" | "end") {
    const first = current.components.find(occupiesCell)?.id
    const added = new Set<string>()
    for (const op of operations) {
        if (op.type === "query.add") continue
        if (op.type === "layout.update" && added.has(op.componentId)) continue
        if (op.type !== "component.add" || (op.beforeId && !added.has(op.beforeId))) return
        if (!op.beforeId && first && placement === "start") op.beforeId = first
        added.add(op.component.id)
    }
    return applyOperations(current, operations)
}

// Matching page filters are references to the visible table. An isolated
// insertion would allocate new IDs for them and silently detach the chart.
function sharesTableFilters(current: WorkspaceDocument, operations: WorkspaceOperation[], plan?: EditPlan) {
    const action = plan?.actions.length === 1 && plan.actions[0]
    if (!action || action.kind !== "addView") return false
    const table = current.components.find(c => c.id === action.targetId)
    const added = operations.filter(op => op.type === "component.add")
    const chart = added.length === 1 && added[0]?.component
    return table?.type === "table" && chart && chart.type === "chart" &&
        (table.period || !!table.pageFilters?.length && isDeepStrictEqual(table.pageFilters, chart.pageFilters))
}

/** The model chooses an operation. Its validated target limits the resulting diff. */
export function prepareWorkspaceEdit(current: WorkspaceDocument | null, output: unknown, restricted = false, plan?: EditPlan) {
    if (!current && !restricted) return
    const parsed = workspaceOperationsSchema.safeParse(output)
    if (!parsed.success) return
    const { operations, placement } = parsed.data
    if (plan && !restricted && current) retainViewConfig(current, operations, plan)
    if (!restricted && placement === "start") normalizePlacement(operations, current)
    const target = editTarget(operations)
    if (!target) return
    // A partial workspace has no plan identifying which consumers of a shared query may change.
    if (restricted && target.type === "query.addFilter" &&
        current?.components.filter(c => c.type !== "placeholder" && c.queryId === target.queryId).length !== 1) return
    if (target.type === "structure" && (restricted || placement)) {
        if (!operations.every((op) => op.type === "query.add" || op.type === "component.add" || op.type === "layout.update")) return
        if (!restricted && current && placement) {
            const local = new Set(operations.flatMap((op) => op.type === "query.add" ? [op.query.id] : []))
            if (operations.some((op) => op.type === "component.add" && !local.has(op.component.queryId)) ||
                sharesTableFilters(current, operations, plan)) {
                const document = placeSharedViews(current, operations, placement)
                return document && { document, target, insertion: undefined }
            }
        }
        // Resolve every reference inside the batch, never against a hidden component.
        const base: WorkspaceDocument = { version: WORKSPACE_DOCUMENT_VERSION, title: "新增内容", description: "", queries: [], components: [] }
        const document = applyOperations(base, operations)
        return document && { document, target, insertion: { base, placement: placement ?? "end" } }
    }
    if (!current || placement) return
    const document = applyOperations(current, operations)
    return document && { document, target, insertion: undefined }
}

// Compare display references by meaning, so renaming an alias cannot switch metrics.
function projection(query: WorkspaceQuery, key: string) {
    if (key === query.timeBucket?.as) return { timeUnit: query.timeBucket.unit }
    const index = query.aggregates?.findIndex((metric) => metric.as === key) ?? -1
    return index < 0 ? { column: key } : { metric: index }
}

// Private comparison only. Never echo rejected operations or filter values to the model.
export function additionScope(candidate: unknown, visible?: WorkspaceDocument | null) {
    const parsed = workspaceOperationsSchema.safeParse(candidate)
    if (!parsed.success) return
    if (parsed.data.placement === "start") normalizePlacement(parsed.data.operations, visible)
    const queries = parsed.data.operations.flatMap((op) => op.type === "query.add" ? [op.query] : [])
    if (!queries.length || queries.some((q) => !q.aggregates?.length || q.lookup || q.distinct || q.having?.length)) return
    const displays = []
    const widths = new Map<string, WorkspaceWidth | undefined>()
    const anchors = new Map<string, { index: number; ordinal: number }>()
    const ordinals = queries.map(() => 0)
    for (const op of parsed.data.operations) {
        if (op.type === "query.add") continue
        if (op.type === "layout.update") {
            if (!widths.has(op.componentId)) return
            widths.set(op.componentId, op.width === "auto" ? undefined : op.width)
            continue
        }
        if (op.type !== "component.add" || (op.component.type !== "metric" && op.component.type !== "chart")) return
        const { component } = op
        const index = queries.findIndex((q) => q.id === component.queryId)
        if (index < 0) return
        const query = queries[index]!
        const fields = component.type === "metric" ? [component.field] : [component.xField, component.yField]
        widths.set(component.id, component.layout?.width)
        // IDs can be regenerated on retry. An internal anchor must still point
        // to the same display, even if another query gains a missing display.
        const before = op.beforeId && (anchors.get(op.beforeId) ?? op.beforeId)
        anchors.set(component.id, { index, ordinal: ordinals[index]!++ })
        displays.push({ index, type: component.type, before,
            chartType: component.type === "chart" ? component.chartType : undefined,
            time: component.type === "chart" ? component.time : undefined,
            period: component.period,
            appearance: component.type === "chart" ? component.appearance : undefined,
            analysis: component.type === "chart" ? component.analysis : undefined,
            series: component.type === "chart" ? component.series?.map(({ field, ...style }) =>
                ({ ...style, field: projection(query, field) })) : undefined,
            splitBy: component.type === "chart" && component.splitBy ? projection(query, component.splitBy) : undefined,
            fields: fields.map((key) => projection(query, key)) })
    }
    return {
        placement: parsed.data.placement, displays, widths: [...widths.values()],
        queries: queries.map((query) => ({
            datasourceId: query.datasourceId, table: query.table, filters: query.filters, timeField: query.timeBucket?.field, timeUnit: query.timeBucket?.unit,
            metricId: query.metricId, limit: query.limit, offset: query.offset,
            order: query.orderBy && [projection(query, query.orderBy.field), query.orderBy.direction],
            metrics: query.aggregates!.map(({ field, fn }) => ({ field, fn })),
            dimensions: (query.groupBy ?? []).filter((key) => key !== query.timeBucket?.as),
        })),
    }
}

type Addition = NonNullable<ReturnType<typeof additionScope>>

// Only the missing queries may acquire new displays. All original measures,
// read scopes, display bindings, widths and relative positions stay fixed.
export function matchesAddition(previous: Addition, candidate: unknown, visible?: WorkspaceDocument | null) {
    const next = additionScope(candidate, visible)
    if (!next || previous.placement !== next.placement || !isDeepStrictEqual(previous.queries, next.queries)) return false
    const displayed = new Set(previous.displays.map(({ index }) => index))
    const prior = next.displays.filter(({ index }) => displayed.has(index))
    const widths = next.widths.filter((_, index) => displayed.has(next.displays[index]!.index))
    return isDeepStrictEqual(previous.displays, prior) && isDeepStrictEqual(previous.widths, widths)
}

// A disposable projection lets the normal validators check the entire read plan
// before a retry. It never becomes an accepted document or model input.
export function missingDisplayProbe(candidate: unknown) {
    const parsed = workspaceOperationsSchema.safeParse(candidate)
    if (!parsed.success) return
    const { operations } = parsed.data
    const bound = new Set(operations.flatMap((op) => op.type === "component.add" ? [op.component.queryId] : []))
    const missing = operations.flatMap((op) => op.type === "query.add" && !bound.has(op.query.id) ? [op.query] : [])
    if (!missing.length) return
    for (const query of missing) {
        operations.push({ type: "component.add", component: {
            id: randomUUID(), type: "metric", title: "检查", queryId: query.id, field: query.fields[0]!,
        } })
    }
    return parsed.data
}
