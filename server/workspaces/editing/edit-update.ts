import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"
import { updateProperties } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceOperation } from "./schemas/operations.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { matchesSeriesUpdate } from "./chart-series.js"

type Component = WorkspaceDocument["components"][number]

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
    if (new Set(aspects).size !== aspects.length) return false
    const rewrite = aspects.includes("query")
    const rebind = aspects.includes("binding")
    const sameSource = queryBefore.datasourceId === queryAfter.datasourceId
    const sameTable = sameSource && queryBefore.table === queryAfter.table
    const sameQuery = equal({ ...queryBefore, id: queryAfter.id }, queryAfter)
    if (rewrite && (sameQuery || !sameSource || !sameTable && !rebind)) return false
    if (!rewrite && !sameQuery && !(rebind && !sameTable)) return false
    const presentation = aspects.filter(aspect => aspect !== "query" && aspect !== "binding")
    const properties = presentation.map(aspect => updateProperties(from, aspect))
    if (properties.some(keys => !keys.length)) return false
    const allowed = properties.flat()
    if (rewrite || rebind) allowed.push("queryId")
    if (rebind) {
        const keys = from.type === "chart" ? ["xField", "yField"] : from.type === "metric" ? ["field"]
            : from.type === "detail" ? ["rowFrom"] : from.type === "table" ? ["rowsFrom"] : []
        if (sameTable && from.queryId === to.queryId && keys.every(k => equal(Reflect.get(from, k), Reflect.get(to, k)))) return false
        allowed.push(...keys)
    }
    const view = actions.find(a => a.kind === "changeView" && a.targetId === id)
    if (view?.kind === "changeView") {
        allowed.push("chartType")
        if (view.title) {
            if (to.title !== view.title) return false
            allowed.push("title")
        }
    }
    if (!rewrite && aspects.includes("series")) {
        if (from.type !== "chart" || to.type !== "chart" ||
            !matchesSeriesUpdate(from, to, queryBefore, queryAfter)) return false
    }
    if (!onlyChanges(from, to, allowed)) return false
    if (aspects.includes("time") && (to.type !== "chart" || !to.time || queryAfter.timeAxis?.as !== to.xField)) return false
    for (const [index, keys] of properties.entries()) {
        // A chart's appearance cannot also stand in for an omitted panel edit.
        const owned = presentation[index] === "presentation" ? keys.filter(key =>
            !(key === "appearance" && aspects.includes("appearance")) &&
            !(key === "fieldLabels" && aspects.includes("series")) && !(key === "title" && view)) : keys
        if (!owned.some(key => !equal(Reflect.get(from, key), Reflect.get(to, key))) &&
            !repeated(operations, from, owned)) return false
    }
    return true
}
