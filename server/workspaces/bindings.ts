import { subviewOf } from "../../shared/workspace-subviews.js"
import { isDeepStrictEqual } from "node:util"
import { controlBinding } from "../../shared/control-binding.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import { chartLinkOwner, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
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
    if ("sections" in binding) delete binding.sections
    if ("kpi" in binding) delete binding.kpi
    if ("panel" in binding) delete binding.panel
    if ("layout" in binding) delete binding.layout
    if (binding.type === "count") {
        const { display: _display, ...data } = binding
        return data
    }
    if (binding.type === "chart" || binding.type === "metric") {
        if ("valueFormat" in binding) delete binding.valueFormat
        if ("fieldLabels" in binding) delete binding.fieldLabels
        if (binding.type === "chart") {
            const { chartType, xFormat: _horizontal, appearance: _appearance, series, ...data } = binding
            return { ...data, numericX: chartType === "scatter", series: series?.map(({ field }) => field) }
        }
    }
    if (binding.type === "table") {
        // Only presentation fields may be ignored here. Keep relations and every data-bearing option.
        if ("columns" in binding) delete binding.columns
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
        // Recheck only the edited rule's binding. Other column settings and
        // dependent components do not gain new data access from presentation.
        for (const { componentId } of displayChanges(previous, document)?.columns ?? []) {
            const target = document.components.find((item) => item.id === componentId)
            if (target?.type === "table") changed.add(target.queryId)
        }
        // A changed link reads both bindings. Recheck the other endpoint even if its
        // saved query alone would still be available outside the current editing scope.
        const edited = new Set(changed)
        for (const child of document.components) {
            const view = subviewOf(child)
            if (!view || child.type === "placeholder") continue
            const owner = document.components.find(item => item.id === view.ownerId)
            if (owner && owner.type !== "placeholder" && (edited.has(child.queryId) || edited.has(owner.queryId))) {
                changed.add(owner.queryId)
                changed.add(child.queryId)
            }
        }
        for (const source of document.components) {
            if (source.type !== "chart" || !source.links?.length) continue
            for (const target of document.components) {
                if (target.type === "placeholder" || !source.links.includes(chartLinkOwner(target))) continue
                if (edited.has(source.queryId) || edited.has(target.queryId)) {
                    changed.add(source.queryId)
                    changed.add(target.queryId)
                }
            }
        }
    }
    return changed
}
