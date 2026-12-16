import { withOwnedViews } from "../../shared/workspace-subviews.js"
import { matchesStatisticLabels } from "./statistic-labels.js"
import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { panelOrder, occupiesCell } from "../../shared/workspace-layout.js"
import { updateProperties } from "../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import { isChartAspect, type EditPlan } from "./schemas/edit-plan.js"
import { sameChartData } from "./chart-config.js"
import { matchesSeriesUpdate } from "./chart-series.js"
import { withoutRemovedLinks } from "../workspaces/editing/structure.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>
type Component = Document["components"][number]

function sameUnits(source: Component, item: Component) {
    return source.type === "chart" && item.type === "chart" && equal(source.valueFormat, item.valueFormat) &&
        equal(source.xFormat, item.xFormat) && equal(source.fieldLabels, item.fieldLabels) && equal(source.time, item.time) &&
        equal(source.series, item.series) && equal(source.appearance, item.appearance) && (!item.links || equal(source.links, item.links))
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
export function redundantViews(before: Document, result: WorkspaceDocument, { actions }: EditPlan) {
    const [action] = actions
    if (result.version !== 2 || actions.length !== 1 || !action || action.kind !== "other") return false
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

function onlyChanges(before: Component, after: Component, keys: string[]) {
    const fixed = (item: Component) => Object.entries(item).filter(([key]) => key !== "layout" && !keys.includes(key))
    return equal(Object.fromEntries(fixed(before)), Object.fromEntries(fixed(after)))
}

// Unchanged properties count only when an explicit patch repeats the exact saved setting.
function repeated(operations: WorkspaceOperation[], item: Component, keys: readonly string[]) {
    if (keys.length !== 1) return false
    return operations.some(op => op.type === "component.update" && op.componentId === item.id &&
        keys.some(key => Object.hasOwn(op.changes, key) && Object.hasOwn(item, key) &&
            equal(Reflect.get(op.changes, key), Reflect.get(item, key))))
}

/** Compare the final, authorized document with the independently chosen goals.
 * This check also covers full-document replacement, not just operation replay. */
export function matchesPlan(before: Document, result: WorkspaceDocument, { actions }: EditPlan, operations: WorkspaceOperation[] = []) {
    if (result.version !== 2 || actions.some((a) => a.kind === "other" || a.kind === "clarify" || a.kind === "unsupported" ||
        a.kind === "addRowDetail" || ["rename", "place", "resize", "formatField", "columnWidth"].includes(a.kind))) return false
    const labels = actions.find((action) => action.kind === "labelFields")
    if (labels) return actions.length === 1 && matchesStatisticLabels(before, result, labels)
    const removed = withOwnedViews(before, new Set(actions.flatMap((a) => a.kind === "remove" ? [a.targetId] : [])))
    const original = new Map(before.components.map((item) => [item.id, withoutRemovedLinks(item, removed)]))
    const next = new Map(result.components.map((item) => [item.id, item]))
    const added = result.components.filter((item) => !original.has(item.id))
    const moved = new Set(actions.flatMap((a) => a.kind === "move" ? [a.targetId] : []))
    const updates = actions.filter((a) => a.kind === "update")
    const layouts = actions.filter((a) => a.kind === "layout")
    const layoutIds = new Set(layouts.flatMap((a) => a.targetIds ?? []))
    const canArrange = (id: string) => layouts.some((a) => !a.targetIds) || layoutIds.has(id)
    const required = actions.flatMap((action) => action.kind === "add" ? action.outputs : [])
    const additions = required.length
    const metadata = new Set(actions.flatMap((a) => a.kind === "workspace" ? [a.aspect] : []))
    const updateIds = new Set(updates.map((a) => a.targetId))
    if (!equal(before.actions, result.actions) || (before.title !== result.title) !== metadata.has("title") ||
        (before.description !== result.description) !== metadata.has("description")) return false
    const fixed = (item: Component) => occupiesCell(item) && original.has(item.id) && !removed.has(item.id) &&
        !moved.has(item.id) && !canArrange(item.id)
    if (!equal(before.components.filter(fixed).map((c) => c.id), result.components.filter(fixed).map((c) => c.id))) return false
    const updated = new Set<string>()
    const cells = panelOrder(result.components.filter(occupiesCell))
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
        const expected = { ...item }
        if (canArrange(id)) {
            if (after.layout) expected.layout = after.layout
            else delete expected.layout
        }
        if (change?.kind === "changeView" && expected.type === "chart") {
            expected.chartType = change.chartType
            if (change.title) expected.title = change.title
        }
        if (!equal(expected, after)) {
            if (!updateIds.has(id)) return false
            updated.add(id)
        }
    }
    for (const query of before.queries) {
        const after = result.queries.find((q) => q.id === query.id)
        const retained = before.components.filter((item) => item.type !== "placeholder" && item.queryId === query.id && !removed.has(item.id))
        if (!after && !retained.length) continue
        if (!equal(query, after)) {
            // Only the table reads the new fields. Its linked counts still use the exact same predicates.
            const append = updates.find(a => a.aspect === "appendFields" && original.get(a.targetId)?.type === "table")
            if (retained.some(item => !updateIds.has(item.id) && !(append && item.type === "count" &&
                item.filtersFrom?.tableId === append.targetId && after && equal({ ...query, fields: after.fields }, after)))) return false
            for (const item of retained) updated.add(item.id)
        }
    }
    for (const query of result.queries) {
        if (before.queries.some((q) => q.id === query.id)) continue
        if (!additions && updates.every((a) => isChartAspect(a.aspect))) return false
        if (before.queries.some((q) => equal({ ...query, id: q.id }, q))) return false
    }
    for (const id of updateIds) {
        const from = original.get(id)
        const to = next.get(id)
        if (!from || !to || from.type === "placeholder" || to.type === "placeholder") return false
        const queryBefore = before.queries.find((q) => q.id === from.queryId)
        const queryAfter = result.queries.find((q) => q.id === to.queryId)
        if (!queryBefore || !queryAfter) return false
        const changes = updates.filter((a) => a.targetId === id)
        const aspects = changes.map((a) => a.aspect)
        const properties = aspects.map(aspect => updateProperties(from, aspect))
        if (properties.every(keys => keys.length)) {
            if (new Set(aspects).size !== aspects.length) return false
            const allowed = properties.flat()
            const view = actions.find(a => a.kind === "changeView" && a.targetId === id)
            if (view?.kind === "changeView") {
                allowed.push("chartType")
                if (view.title) {
                    if (to.title !== view.title) return false
                    allowed.push("title")
                }
            }
            if (aspects.includes("series")) {
                if (from.type !== "chart" || to.type !== "chart" ||
                    !matchesSeriesUpdate(before, result, from, to, queryBefore, queryAfter)) return false
            } else if (!equal(queryBefore, queryAfter)) return false
            if (!onlyChanges(from, to, allowed)) return false
            if (aspects.includes("time") && (to.type !== "chart" || !to.time || queryAfter.timeBucket?.as !== to.xField)) return false
            for (const [index, keys] of properties.entries()) {
                // A chart's appearance cannot also stand in for an omitted panel edit.
                const owned = aspects[index] === "presentation" ? keys.filter(key =>
                    !(key === "appearance" && aspects.includes("appearance")) &&
                    !(key === "fieldLabels" && aspects.includes("series")) && !(key === "title" && view)) : keys
                if (!owned.some(key => !equal(Reflect.get(from, key), Reflect.get(to, key))) &&
                    !repeated(operations, from, owned)) return false
            }
            updated.add(id)
            continue
        }
        if (changes.length !== 1) return false
        const update = changes[0]!
        const sameQuery = equal({ ...queryBefore, id: queryAfter.id }, queryAfter)
        const rebound = queryBefore.datasourceId !== queryAfter.datasourceId || queryBefore.table !== queryAfter.table
        if (update.aspect === "query") {
            if (rebound || sameQuery || !equal({ ...from, queryId: to.queryId, layout: to.layout }, { ...to, layout: to.layout })) return false
        } else if (update.aspect === "appendFields") {
            const fields = queryAfter.fields
            if (from.type !== "table" || to.type !== "table" || !onlyChanges(from, to, ["columns"]) ||
                !equal({ ...queryBefore, fields }, queryAfter) || fields.length <= queryBefore.fields.length ||
                !equal(fields.slice(0, queryBefore.fields.length), queryBefore.fields) ||
                !fields.slice(queryBefore.fields.length).every((field) => to.columns?.some((column) => column.field === field))) return false
        } else if (update.aspect === "binding") {
            if (!sameQuery && !rebound) return false
            const keys = from.type === "chart" ? ["xField", "yField"] : from.type === "metric" ? ["field"]
                : from.type === "detail" ? ["rowFrom"] : from.type === "table" ? ["rowsFrom"] : []
            if (!onlyChanges(from, to, ["queryId", ...keys]) || (!rebound && onlyChanges(from, to, ["queryId"]))) return false
        } else return false
    }
    const remaining = new Set(added)
    for (const action of actions) {
        if (!("targetId" in action) || !action.targetId) continue
        const source = original.get(action.targetId)
        if (!source || (action.kind !== "remove" && removed.has(source.id))) return false
        if (action.kind === "update" && !updated.has(source.id)) return false
        if (action.kind !== "copy" && action.kind !== "addView") continue
        if (action.kind === "addView" && source.type === "table") {
            const query = before.queries.find(q => q.id === source.queryId)
            if (source.rowsFrom || !query || !equal(query, result.queries.find(q => q.id === source.queryId))) return false
            const chart = added.find(c => remaining.has(c) && c.type === "chart" && c.queryId === source.queryId &&
                c.chartType === action.chartType && matchesPosition(action, c, cells, original) && !alreadyDisplayed(c, result.components))
            if (!chart) return false
            remaining.delete(chart)
            continue
        }
        if (action.kind === "addView" && cells.some((item) => {
            const prior = original.get(item.id)
            return prior?.type === "chart" && item.type === "chart" && sameChartData(source, prior) && sameChartData(prior, item) &&
                prior.chartType === action.chartType && item.chartType === action.chartType && matchesPosition(action, item, cells, original)
        })) continue
        const match = added.find((item) => remaining.has(item) && (action.kind === "copy"
            ? equal({ ...source, id: item.id, title: item.title, links: undefined }, { ...item, links: undefined }) && item.type === "chart" && !item.links
            : item.type === "chart" && sameChartData(source, item) && sameUnits(source, item) && item.chartType === action.chartType &&
                matchesPosition(action, item, cells, original) && !alreadyDisplayed(item, result.components)))
        if (!match) return false
        remaining.delete(match)
    }
    const pool = [...remaining]
    // Match specific shapes before a generic chart, retaining multiplicity.
    for (const output of required.sort((a, b) => Number(a === "chart") - Number(b === "chart"))) {
        const index = pool.findIndex((item) => item.type === output || (item.type === "chart" && item.chartType === output))
        if (index < 0) return false
        pool.splice(index, 1)
    }
    return remaining.size === additions && ![...remaining].some((item) => item.type === "placeholder") &&
        [...remaining].every((item) => !alreadyDisplayed(item, result.components))
}
