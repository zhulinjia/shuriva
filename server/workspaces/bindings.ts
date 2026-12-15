import { isDeepStrictEqual } from "node:util"
import { controlBinding } from "../../shared/control-binding.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { ServiceError } from "../errors.js"

type DataComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>

export function assertReadEnabled(catalog: ReadActionCatalog, related = false) {
    if (!catalog.has("data.query") || (related && !catalog.has("data.relatedRows"))) {
        throw new ServiceError("forbidden", "当前实例未启用此查询能力。", "workspace_action_unavailable")
    }
}

function bindingOf(component: DataComponent) {
    const { title: _title, ...binding } = component
    if (binding.type === "count") {
        const { display: _display, ...data } = binding
        return data
    }
    if (binding.type === "table") {
        // Only presentation fields may be ignored here. Keep relations and every data-bearing option.
        if ("columns" in binding) delete binding.columns
        if ("computed" in binding) delete binding.computed
        if ("views" in binding) delete binding.views
    }
    if ("controls" in binding) return { ...binding, controls: binding.controls?.map(controlBinding) }
    return binding
}

/** Compare only against the server's saved revision. Components sharing a query also share its validation scope. */
export function changedBindingQueries(document: WorkspaceDocument, previous?: WorkspaceDocument) {
    if (!previous || previous.version !== document.version) return new Set(document.queries.map((query) => query.id))
    const changed = new Set<string>()
    const priorQueries = new Map(previous.queries.map((query) => [query.id, query]))
    const priorComponents = new Map(previous.components.map((component) => [component.id, component]))
    for (const query of document.queries) {
        if (!isDeepStrictEqual(query, priorQueries.get(query.id))) changed.add(query.id)
    }
    // Only a change to the table itself or its base query reaches its dependants.
    // A count card can add its own conditions without changing the parent table's rows.
    const changedTables = new Set(document.components.flatMap((component) =>
        component.type === "table" && changed.has(component.queryId) ? [component.id] : []))
    for (const component of document.components) {
        if (component.type === "placeholder") continue
        const prior = priorComponents.get(component.id)
        if (prior && prior.type !== "placeholder" && isDeepStrictEqual(bindingOf(component), bindingOf(prior))) continue
        changed.add(component.queryId)
        if (component.type === "table") changedTables.add(component.id)
    }
    // A dependent read executes the table's conditions even if its own query was untouched.
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type !== "table" && component.type !== "detail") continue
            const parent = component.type === "table" ? component.rowsFrom : component.rowFrom
            if (parent && changedTables.has(parent.componentId)) changed.add(component.queryId)
        }
    }
    return changed
}
