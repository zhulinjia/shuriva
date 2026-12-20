import { isDeepStrictEqual as equal } from "node:util"
import { periodTitle } from "../../shared/calendar-days.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { updateProperties } from "../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceOperation } from "../workspaces/editing/schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { matchesSeriesUpdate } from "./chart-series.js"

type Component = WorkspaceDocument["components"][number]

type Bound = Exclude<Component, { type: "placeholder" }>
type Update = Extract<EditPlan["actions"][number], { kind: "update" }>
type Context = { before: WorkspaceDocument; result: WorkspaceDocument; actions: EditPlan["actions"]; updates: Update[] }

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

// Compare only after private conditions have been restored. A new query ID may isolate
// the selected component from its siblings, but does not represent a business change.
function matchesQueryChange(before: WorkspaceQuery, after: WorkspaceQuery, changes: Update["queryChanges"]) {
    if (!changes) return false
    const keys = Object.keys({ ...before, ...after }) as (keyof WorkspaceQuery)[]
    const changed = keys.filter(key => key === "distinct" ? !!before.distinct !== !!after.distinct :
        key !== "id" && !equal(before[key], after[key]))
    if (changed.length !== Object.keys(changes).length || !changed.every(key => Object.hasOwn(changes, key))) return false
    if (changes.distinct !== undefined && changes.distinct !== !!after.distinct) return false
    if (changes.fields && !equal(changes.fields, after.fields)) return false
    if (changes.groupBy && !equal(changes.groupBy, after.groupBy ?? [])) return false
    return !changes.aggregates || equal(changes.aggregates, after.aggregates ?? [])
}

function matchesDataUpdate(from: Bound, to: Bound, queryBefore: WorkspaceQuery, queryAfter: WorkspaceQuery, update: Update) {
    const sameQuery = equal({ ...queryBefore, id: queryAfter.id }, queryAfter)
    const rebound = queryBefore.datasourceId !== queryAfter.datasourceId || queryBefore.table !== queryAfter.table
    if (update.aspect === "query") {
        if (rebound || sameQuery || !matchesQueryChange(queryBefore, queryAfter, update.queryChanges) ||
            !equal({ ...from, queryId: to.queryId, layout: to.layout }, { ...to, layout: to.layout })) return false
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
    return true
}

// Each planned aspect must have its own effect or explicit, identical operation.
export function matchesUpdate({ before, result, actions, updates }: Context, from: Component, to: Component,
    operations: WorkspaceOperation[]) {
    if (from.type === "placeholder" || to.type === "placeholder") return false
    const id = from.id
    const queryBefore = before.queries.find((q) => q.id === from.queryId)
    const queryAfter = result.queries.find((q) => q.id === to.queryId)
    if (!queryBefore || !queryAfter) return false
    const changes = updates.filter((a) => a.targetId === id)
    const aspects = changes.map((a) => a.aspect)
    const properties = aspects.map(aspect => updateProperties(from, aspect))
    if (properties.some(keys => !keys.length)) {
        return changes.length === 1 && matchesDataUpdate(from, to, queryBefore, queryAfter, changes[0]!)
    }
    if (new Set(aspects).size !== aspects.length) return false
    const allowed = properties.flat()
    if (aspects.includes("period") && to.title === periodTitle(from, to.period)) allowed.push("title")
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
    return true
}
