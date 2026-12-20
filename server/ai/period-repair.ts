import { isDeepStrictEqual } from "node:util"
import { rangeKey } from "../../shared/calendar-days.js"
import { timeRangeSchema } from "../../shared/schemas/time-range.js"
import { workspaceDocumentSchema, workspaceProposalSchema, type WorkspaceDocument, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DraftPath } from "../../shared/schemas/assistant-trace.js"
import { isDateTime } from "../datasources/query-binding.js"
import { statedDates } from "./time-evidence.js"
import type { DraftRequest } from "./draft-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

// Multiple unconfirmed calendar windows can be proposed again as card periods.
// Compare each card with its own resolved query so equivalent queries may be shared.
function calendarBounds(filters: WorkspaceQuery["filters"]) {
    const bounds = filters.filter(f => typeof f.value === "string" && /^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00)?$/u.test(f.value))
    const field = bounds[0]?.field
    if (!field || !bounds.every(f => f.field === field)) return
    if (bounds.length === 1 && bounds[0]?.operator === "eq" || bounds.length === 2 &&
        bounds.some(f => f.operator === "gte") && bounds.some(f => f.operator === "lt" || f.operator === "lte")) {
        return { field, bounds }
    }
}

const units = new Map([["秒", "second"], ["分钟", "minute"], ["小时", "hour"], ["天", "day"], ["日", "day"],
    ["周", "week"], ["月", "month"], ["季度", "quarter"], ["年", "year"]])

// Only constrain a retry when the original request identifies its periods.
// This evidence never becomes an executable filter or a model instruction.
export function namedPeriods(text: string) {
    const compact = text.normalize("NFKC").replace(/\s+/gu, "")
    const results = new Set<string>()
    function collect(input: unknown) {
        const range = timeRangeSchema.safeParse(input).data
        if (range) results.add(rangeKey(range))
    }
    for (const m of compact.matchAll(/(?:最近|近|过去)(\d+)个?(秒|分钟|小时|天|日|周|月|季度|年)/gu)) {
        collect({ type: "rolling", unit: units.get(m[2]!), count: Number(m[1]) })
    }
    for (const m of compact.matchAll(/(今|昨|前)[天日]/gu)) {
        collect({ type: "calendar", unit: "day", offset: m[1] === "今" ? 0 : m[1] === "昨" ? -1 : -2 })
    }
    for (const m of compact.matchAll(/(上|本|这|当)个?(周|月|季度|年)(?!\d|初|至今|同期)/gu)) {
        collect({ type: "calendar", unit: units.get(m[2]!), offset: m[1] === "上" ? -1 : 0 })
    }
    for (const m of compact.matchAll(/(?<!\d|月)(?:(本|上|这|当|每)个?月)?(\d{1,2})[号日][到至~—-](\d{1,2})[号日]/gu)) {
        collect({ type: "calendar", unit: "month", offset: m[1] === "上" ? -1 : 0, startDay: Number(m[2]), endDay: Number(m[3]) })
    }
    return [...results]
}

export function requestedPeriods(request?: DraftRequest) {
    if (!request) return []
    for (const text of [request.instruction, request.clarification, request.goal]) {
        if (!text) continue
        const selected = namedPeriods(text)
        if (selected.length) return selected
    }
    return []
}

function sameFilters(left: WorkspaceQuery["filters"] = [], right: WorkspaceQuery["filters"] = []) {
    const remaining = [...right]
    for (const filter of left) {
        const match = remaining.findIndex(item => isDeepStrictEqual(item, filter))
        if (match < 0) return false
        remaining.splice(match, 1)
    }
    return !remaining.length
}

// Cards with the same measure and filters must still cover each requested
// interval once. Different measures may legitimately share an interval.
export function preservesPeriods(candidate: unknown, paths: DraftPath[], request: DraftRequest) {
    const indices = paths.flatMap(path => path[0] === "components" && typeof path[1] === "number" &&
        path[2] === "period" && path[3] === "range" ? [path[1]] : [])
    if (!indices.length) return true
    const requested = requestedPeriods(request)
    if (requested.length < 2) return true
    const components = workspaceProposalSchema.safeParse(candidate).data?.components
    if (!components) return false
    return indices.every(index => {
        const card = components[index]
        if (!card || card.type === "placeholder" || !card.period) return false
        if (card.type !== "count" && card.type !== "metric") return true
        const group = components.flatMap(other => other.type === card.type && other.queryId === card.queryId &&
            other.period && other.period.field === card.period?.field &&
            ((card.type === "metric" && other.type === "metric" && other.field === card.field) ||
                (card.type === "count" && other.type === "count" && sameFilters(other.filters, card.filters)))
            ? [rangeKey(other.period.range)] : [])
        return group.length !== requested.length || requested.every(range => group.includes(range))
    })
}

function signature({ queries, components, actions, apiActions }: WorkspaceDocument, initial?: GenerationScope) {
    if (actions?.length || apiActions?.length) return
    const cards = []
    for (const card of components) {
        if (card.type === "placeholder" || card.type === "chart" && card.time) return
        const query = queries.find(q => q.id === card.queryId)
        if (!query || query.sql || query.api) return
        // Failed proposals never enter model history. Fresh IDs, labels and layout
        // may differ, but each named window must keep the exact same read plan.
        const { period, queryId: _queryId, id: _cardId, title, layout: _layout, ...view } = card
        const [range, other] = namedPeriods(title)
        if (!range || other) return
        const { id: _id, filters, ...data } = query
        if (initial) {
            const dates = calendarBounds(filters)
            if (!dates || period) return
            const column = initial.getDataset(query.datasourceId, query.table)?.columns.find(c => c.name === dates.field)
            if (!column || !isDateTime(column.type)) return
            cards.push({ view, data, range, field: dates.field, filters: filters.filter(f => !dates.bounds.includes(f)) })
        } else {
            if (!period || rangeKey(period.range) !== range) return
            cards.push({ view, data, range, field: period.field, filters })
        }
    }
    if (new Set(cards.map(c => c.range)).size === cards.length) return cards
}

export function periodRepair(candidate: unknown, issue: WorkspaceDraftIssue, request: DraftRequest, scope: GenerationScope) {
    const [root, index, key, value] = issue.path
    if (root !== "queries" || !issue.path.includes("filters") ||
        (issue.code !== "unconfirmed_query_value" && issue.code !== "invalid_binding") ||
        statedDates([request.instruction, request.goal, request.clarification], request.today).size) return
    const original = workspaceDocumentSchema.safeParse(candidate).data
    if (!original || !original.components.length) return
    if (issue.code === "unconfirmed_query_value") {
        if (typeof index !== "number" || key !== "filters" || typeof value !== "number") return
        const filters = original.queries[index]?.filters
        if (!filters || !calendarBounds(filters)?.bounds.some(f => f === filters[value])) return
    }
    const baseline = signature(original, scope)
    const requested = requestedPeriods(request)
    if (baseline && baseline.length === requested.length && baseline.every(c => requested.includes(c.range))) {
        return (next: WorkspaceDocument) => isDeepStrictEqual(baseline, signature(next))
    }
}
