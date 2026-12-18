import { reservedConditions, validateViewReferences } from "../../shared/schemas/workspace-blocks/table-views.js"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { validateFormatReferences } from "../../shared/schemas/workspace-blocks/table-format.js"

const publicProperties = new Set(["field", "label", "format", "precision", "currency", "scale", "timeZone",
    "width", "order", "pin", "hidden", "wrap", "align", "group"])

export function publicColumns(columns?: WorkspaceTableColumn[]) {
    return columns?.map(column => Object.fromEntries(Object.entries(column).filter(([key]) => publicProperties.has(key))))
        .filter(item => Object.keys(item).length > 1)
}

// Whole-document proposals cannot echo private literals that were omitted from the model context.
export function retainPrivateColumns(before: WorkspaceDocument, next: WorkspaceDocument) {
    for (const component of next.components) {
        if (component.type !== "table") continue
        const table = before.components.find((item) => item.id === component.id)
        if (table?.type !== "table" || table.queryId !== component.queryId) continue
        const query = next.queries.find(({ id }) => id === table.queryId)
        const previous = before.queries.find(({ id }) => id === table.queryId)
        if (!query || !previous || query.datasourceId !== previous.datasourceId || query.table !== previous.table || query.metricId !== previous.metricId ||
            JSON.stringify([query.lookup, query.aggregates, query.timeBucket]) !==
                JSON.stringify([previous.lookup, previous.aggregates, previous.timeBucket])) continue
        const fixed = reservedConditions(query.filters.length, component.controls)
        const views = table.views?.map((view) => ({
            ...view, columns: view.columns.filter(({ field }) => query.fields.includes(field)),
        })).filter((view) => view.columns.some((column) => !column.hidden) && validateViewReferences([view], query.fields, fixed))
        if (views?.length) component.views = views
        if (!table.columns) continue
        const merged = new Map(component.columns?.map((column) => [column.field, column]))
        for (const { field, rules, hint, dictionary, displayPlan } of table.columns) {
            if (!query.fields.includes(field) || (!rules && !hint && !dictionary && !displayPlan)) continue
            const column: WorkspaceTableColumn = { field, ...merged.get(field) }
            if (displayPlan) column.displayPlan = displayPlan
            if (hint && column.hint === undefined) column.hint = hint
            if (dictionary && !column.dictionary) column.dictionary = dictionary
            if (rules && !column.rules && validateFormatReferences([{ rules }], query.fields)) column.rules = rules
            if (Object.keys(column).length > 1) merged.set(field, column)
        }
        if (merged.size) component.columns = [...merged.values()]
    }
}
