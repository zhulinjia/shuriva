import { withOwnedViews } from "../../shared/workspace-subviews.js"
import { matchesStatisticLabels } from "./statistic-labels.js"
import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { matchesTableView } from "./table-chart-view.js"
import { panelOrder, occupiesCell } from "../../shared/workspace-layout.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { isChartAspect, type EditPlan } from "./schemas/edit-plan.js"
import { sameChartData } from "./chart-config.js"
import { matchesUpdate } from "./edit-update.js"

type Component = WorkspaceDocument["components"][number]

function indexPlan(before: WorkspaceDocument, result: WorkspaceDocument, actions: EditPlan["actions"]) {
    const removed = withOwnedViews(before, new Set(actions.flatMap((a) => a.kind === "remove" ? [a.targetId] : [])))
    const original = new Map(before.components.map((item) => [item.id, item]))
    const next = new Map(result.components.map((item) => [item.id, item]))
    const moved = new Set(actions.flatMap((a) => a.kind === "move" ? [a.targetId] : []))
    const updates = actions.filter((a) => a.kind === "update")
    const layouts = actions.filter((a) => a.kind === "layout")
    const layoutIds = new Set(layouts.flatMap((a) => a.targetIds ?? []))
    const required = actions.flatMap((action) => action.kind === "add" ? action.outputs : [])
    const metadata = new Set(actions.flatMap((a) => a.kind === "workspace" ? [a.aspect] : []))
    const updateIds = new Set(updates.map((a) => a.targetId))
    const cells = panelOrder(result.components.filter(occupiesCell))
    const unrestricted = layouts.some(a => !a.targetIds)
    const canArrange = (id: string) => unrestricted || layoutIds.has(id)
    return { original, next, removed, moved, layouts, layoutIds, canArrange, cells, required, metadata, updates, updateIds,
        actions, before, result }
}

type Plan = ReturnType<typeof indexPlan>

function matchesLayout({ before, result, original, next, removed, moved, layouts, layoutIds, canArrange, cells }: Plan) {
    const fixed = (item: Component) => occupiesCell(item) && original.has(item.id) && !removed.has(item.id) &&
        !moved.has(item.id) && !canArrange(item.id)
    if (!equal(before.components.filter(fixed).map((c) => c.id), result.components.filter(fixed).map((c) => c.id))) return false
    const oldOrder = panelOrder(before.components.filter(occupiesCell)).filter(c => next.has(c.id)).map((c) => c.id)
    const newOrder = cells.filter((c) => original.has(c.id)).map((c) => c.id)
    for (const id of moved) {
        if (!next.has(id) || oldOrder.indexOf(id) === newOrder.indexOf(id)) return false
    }
    const arranged = (id: string) => oldOrder.indexOf(id) !== newOrder.indexOf(id) ||
        !equal(next.get(id)?.layout, original.get(id)?.layout)
    for (const action of layouts) {
        if (action.targetIds ? !action.targetIds.every(arranged) : !newOrder.some(arranged)) return false
    }
    for (const id of layoutIds) if (!oldOrder.includes(id) || !newOrder.includes(id)) return false
    return true
}

function matchesExisting(plan: Plan, operations: WorkspaceOperation[]) {
    const { original, next, removed, actions, updateIds, updates, canArrange } = plan
    for (const [id, item] of original) {
        const after = next.get(id)
        if (removed.has(id)) {
            if (after) return false
            continue
        }
        if (!after || after.type !== item.type) return false
        const change = actions.find((a) => a.kind === "changeView" && a.targetId === id)
        if (change?.kind === "changeView") {
            const adjustingData = updates.some((a) => a.targetId === id && (a.aspect === "series" || a.aspect === "time" || a.aspect === "analysis" || a.aspect === "pageFilters"))
            if (after.type !== "chart" || (!adjustingData && !sameChartData(item, after)) || after.chartType !== change.chartType) return false
        } else if (item.type === "chart" && after.type === "chart" && after.chartType !== item.chartType) return false
        if (!canArrange(id) && !equal(after.layout, item.layout)) return false
        if (updateIds.has(id)) {
            if (!matchesUpdate(plan, item, after, operations)) return false
            continue
        }
        const expected = { ...item }
        if (canArrange(id)) {
            if (after.layout) expected.layout = after.layout
            else delete expected.layout
        }
        if (change?.kind === "changeView" && expected.type === "chart") {
            expected.chartType = change.chartType
            if (change.title) expected.title = change.title
        }
        if (!equal(expected, after)) return false
    }
    return true
}

function matchesQueries({ before, result, removed, updates, updateIds, required }: Plan, derived: Set<string>) {
    for (const query of before.queries) {
        const after = result.queries.find((q) => q.id === query.id)
        const retained = before.components.filter((item) => item.type !== "placeholder" && item.queryId === query.id && !removed.has(item.id))
        if (!after && !retained.length) continue
        if (!equal(query, after) && retained.some(item => !updateIds.has(item.id))) return false
    }
    for (const query of result.queries) {
        if (before.queries.some((q) => q.id === query.id)) continue
        if (!required.length && !derived.has(query.id) && updates.every((a) => isChartAspect(a.aspect))) return false
        if (before.queries.some((q) => equal({ ...query, id: q.id }, q))) return false
    }
    return true
}

function sameUnits(source: Component, item: Component) {
    return source.type === "chart" && item.type === "chart" && equal(source.valueFormat, item.valueFormat) &&
        equal(source.xFormat, item.xFormat) && equal(source.fieldLabels, item.fieldLabels) && equal(source.time, item.time) && equal(source.period, item.period) &&
        equal(source.series, item.series) && equal(source.appearance, item.appearance)
}

function alreadyDisplayed(item: Component, components: Iterable<Component>) {
    for (const prior of components) {
        if (prior.id === item.id) continue
        if (item.type === "chart" && prior.type === "chart" && sameChartData(prior, item) && prior.chartType === item.chartType) return true
        if (equal({ ...prior, id: item.id, title: item.title, layout: item.layout }, { ...item, layout: item.layout })) return true
    }
    return false
}

// An otherwise unchanged document with only redundant views is a no-op.
// Only an explicit copy may intentionally add another identical view.
export function redundantViews(before: WorkspaceDocument, result: WorkspaceDocument, { actions }: EditPlan) {
    const [action] = actions
    if (actions.length !== 1 || !action || action.kind !== "other") return false
    const original = new Set(before.components.map((c) => c.id))
    const added = result.components.filter((c) => !original.has(c.id))
    return added.length > 0 && added.every((item) => item.type === "chart" && alreadyDisplayed(item, before.components)) &&
        equal(before, { ...result, components: result.components.filter((item) => original.has(item.id)) })
}

function matchesPosition(action: Extract<EditPlan["actions"][number], { kind: "addView" }>, item: Component,
    cells: Component[], originals: Map<string, Component>) {
    if (action.title && action.title !== item.title) return false
    if (!action.position) return true
    const index = cells.indexOf(item)
    const neighbors = cells.filter((c) => originals.has(c.id))
    const preceding = cells.slice(0, index).filter((c) => originals.has(c.id)).length
    switch (action.position) {
        case "start": return preceding === 0
        case "end": return preceding === neighbors.length
        case "before": return neighbors[preceding]?.id === action.targetId
        case "after": return neighbors[preceding - 1]?.id === action.targetId
    }
}

function matchesAdditions({ before, result, actions, original, cells, required }: Plan, derived: Set<string>) {
    const added = result.components.filter((item) => !original.has(item.id))
    const remaining = new Set(added)
    for (const action of actions) {
        if (action.kind !== "copy" && action.kind !== "addView") continue
        const source = original.get(action.targetId)!
        if (action.kind === "addView" && source.type === "table") {
            const query = before.queries.find(q => q.id === source.queryId)
            if (source.rowsFrom || !query || !equal(query, result.queries.find(q => q.id === source.queryId))) return false
            const chart = added.find(c => remaining.has(c) && c.type === "chart" &&
                matchesTableView(source, query, c, before, result) &&
                c.chartType === action.chartType && matchesPosition(action, c, cells, original) && !alreadyDisplayed(c, result.components))
            if (chart?.type !== "chart") return false
            if (chart.queryId !== source.queryId) derived.add(chart.queryId)
            remaining.delete(chart)
            continue
        }
        if (action.kind === "addView" && cells.some((item) => {
            const prior = original.get(item.id)
            return prior?.type === "chart" && item.type === "chart" && sameChartData(source, prior) && sameChartData(prior, item) &&
                prior.chartType === action.chartType && item.chartType === action.chartType && matchesPosition(action, item, cells, original)
        })) continue
        const match = added.find((item) => remaining.has(item) && (action.kind === "copy"
            ? item.type === "chart" && equal({ ...source, id: item.id, title: item.title }, item)
            : item.type === "chart" && sameChartData(source, item) && sameUnits(source, item) && item.chartType === action.chartType &&
                matchesPosition(action, item, cells, original) && !alreadyDisplayed(item, result.components)))
        if (!match) return false
        remaining.delete(match)
    }
    const pool = [...remaining]
    // A standalone addition cannot turn into a child of an existing table.
    // A newly inserted table can still bring its own detail in the same batch.
    const newTables = new Set(pool.filter(item => item.type === "table").map(item => item.id))
    for (const item of pool) {
        if (occupiesCell(item)) continue
        const owner = item.type === "detail" ? item.rowFrom?.componentId : item.type === "table" ? item.rowsFrom?.componentId : undefined
        if (!owner || !newTables.has(owner)) return false
    }
    // Match specific shapes before a generic chart, retaining multiplicity.
    for (const output of required.sort((a, b) => Number(a === "chart") - Number(b === "chart"))) {
        const index = pool.findIndex((item) => item.type === output || (item.type === "chart" && item.chartType === output))
        if (index < 0) return false
        pool.splice(index, 1)
    }
    return remaining.size === required.length && ![...remaining].some((item) => item.type === "placeholder") &&
        [...remaining].every((item) => !alreadyDisplayed(item, result.components))
}

function validTargets({ actions, removed, original }: Plan) {
    return actions.every(action => {
        switch (action.kind) {
            case "changeView":
            case "move":
            case "update":
            case "copy":
            case "addView": return original.has(action.targetId) && !removed.has(action.targetId)
            case "remove": return original.has(action.targetId)
            case "add": return action.count === undefined || action.count === action.outputs.length
            case "layout":
            case "workspace": return true
            // Other actions need their own scoped verifier or a locally compiled expected document.
            default: return false
        }
    })
}

/** Compare the final, authorized document with the independently chosen goals.
 * This check also covers full-document replacement, not just operation replay. */
export function matchesPlan(before: WorkspaceDocument, result: WorkspaceDocument, { actions }: EditPlan, operations: WorkspaceOperation[] = []) {
    if (!actions.length) return false
    const labels = actions.find((action) => action.kind === "labelFields")
    if (labels) return actions.length === 1 && matchesStatisticLabels(before, result, labels)
    const plan = indexPlan(before, result, actions)
    const { metadata } = plan
    if (!equal(before.actions, result.actions) || (before.title !== result.title) !== metadata.has("title") ||
        (before.description !== result.description) !== metadata.has("description")) return false
    const derived = new Set<string>()
    return validTargets(plan) && matchesLayout(plan) && matchesExisting(plan, operations) &&
        matchesAdditions(plan, derived) && matchesQueries(plan, derived)
}
