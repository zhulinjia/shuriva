import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"

export type FieldComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type Rename = (field: string) => string

// Only field positions are visited. Titles, filter values, aliases and display text are never rewritten.
export function visitQueryFields(query: WorkspaceQuery, rename: Rename) {
    const aliases = new Set([...query.aggregates ?? [], ...query.lookup?.fields ?? []].map(item => item.as))
    if (query.timeBucket) aliases.add(query.timeBucket.as)
    const physical = (field: string) => aliases.has(field) ? field : rename(field)
    query.fields = query.fields.map(physical)
    if (query.groupBy) query.groupBy = query.groupBy.map(physical)
    if (query.timeBucket) query.timeBucket.field = rename(query.timeBucket.field)
    if (query.orderBy) query.orderBy.field = physical(query.orderBy.field)
    for (const filter of query.filters) filter.field = physical(filter.field)
    for (const aggregate of query.aggregates ?? []) {
        if (aggregate.fn !== "countRows") aggregate.field = rename(aggregate.field)
    }
}

export function visitDisplayFields(item: FieldComponent, rename: Rename) {
    for (const input of item.pageFilters ?? []) input.field = rename(input.field)
    if (item.period) item.period.field = rename(item.period.field)
    if (item.type === "count") {
        for (const filter of item.filters ?? []) filter.field = rename(filter.field)
    }
    if (item.type === "table") {
        for (const control of item.controls ?? []) control.field = rename(control.field)
        for (const column of item.columns ?? []) {
            column.field = rename(column.field)
            for (const rule of column.rules ?? []) for (const test of rule.when) {
                if (test.field) test.field = rename(test.field)
                if (test.compareField) test.compareField = rename(test.compareField)
            }
        }
        if (item.recordView) visitView(item.recordView, rename)
    }
    if (item.type === "detail") {
        for (const section of item.sections ?? []) for (const field of section.fields) field.field = rename(field.field)
    }
    if (item.type === "metric" || item.type === "chart") {
        for (const label of item.fieldLabels ?? []) label.field = rename(label.field)
    }
    if (item.type === "metric") item.field = rename(item.field)
    if (item.type === "chart") {
        item.xField = rename(item.xField)
        item.yField = rename(item.yField)
        if (item.splitBy) item.splitBy = rename(item.splitBy)
        for (const series of item.series ?? []) series.field = rename(series.field)
    }
}

function visitView(view: NonNullable<Extract<FieldComponent, { type: "table" }>["recordView"]>, rename: Rename) {
    if ("titleField" in view) view.titleField = rename(view.titleField)
    if ("dateField" in view) view.dateField = rename(view.dateField)
    if ("valueField" in view) view.valueField = rename(view.valueField)
    if (view.kind === "kanban") view.groupField = rename(view.groupField)
    if (view.kind === "tree") {
        view.idField = rename(view.idField)
        view.parentField = rename(view.parentField)
    }
    if (view.kind === "pivot") {
        view.rowField = rename(view.rowField)
        view.columnField = rename(view.columnField)
    }
}

export function automaticRepair(document: WorkspaceDocument, query: WorkspaceQuery, items: FieldComponent[]) {
    if (query.api || query.sql || query.metricId || query.lookup) return false
    const ids = new Set(items.map(item => item.id))
    if (document.actions?.some(action => ids.has(action.trigger.componentId))) return false
    if (document.components.some(item => item.type === "table" && item.rowsFrom && ids.has(item.rowsFrom.componentId)
        || item.type === "detail" && item.rowFrom && ids.has(item.rowFrom.componentId))) return false
    return items.every(item => {
        if ("transforms" in item && item.transforms?.length) return false
        if (item.type === "table") return !item.form && !item.views && !item.rowsFrom && !item.columns?.some(c => c.displayPlan)
        return item.type !== "detail" || !item.rowFrom
    })
}

export function queryDependencies(query: WorkspaceQuery, item: FieldComponent) {
    const fields = new Set<string>()
    const collect = (name: string) => { fields.add(name); return name }
    visitQueryFields(structuredClone(query), collect)
    if (item.type === "count") for (const filter of item.filters ?? []) collect(filter.field)
    if (item.type === "table") for (const control of item.controls ?? []) collect(control.field)
    for (const control of item.pageFilters ?? []) collect(control.field)
    for (const linked of query.lookup?.fields ?? []) fields.delete(linked.as)
    return fields
}
