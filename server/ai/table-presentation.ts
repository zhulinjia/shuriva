import { validateComputedReferences } from "../../shared/schemas/workspace-blocks/computed.js"
import { reservedConditions, validateViewReferences } from "../../shared/schemas/workspace-blocks/table-views.js"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { validateFormatReferences } from "../../shared/schemas/workspace-blocks/table-format.js"

// Whole-document proposals cannot echo private literals that were omitted from the model context.
export function retainPrivateColumns(before: WorkspaceDocument, next: WorkspaceDocument) {
    if (before.version !== 2 || next.version !== 2) return
    for (const component of next.components) {
        if (component.type !== "table") continue
        const table = before.components.find((item) => item.id === component.id)
        if (table?.type !== "table" || table.queryId !== component.queryId) continue
        const query = next.queries.find(({ id }) => id === table.queryId)
        const previous = before.queries.find(({ id }) => id === table.queryId)
        if (!query || !previous || query.datasourceId !== previous.datasourceId || query.table !== previous.table ||
            JSON.stringify([query.lookup, query.aggregates, query.timeBucket]) !==
                JSON.stringify([previous.lookup, previous.aggregates, previous.timeBucket])) continue
        const fixed = reservedConditions(query.filters.length, component.controls)
        const views = table.views?.map((view) => ({
            ...view, columns: view.columns.filter(({ field }) => query.fields.includes(field)),
        })).filter((view) => view.columns.some((column) => !column.hidden) && validateViewReferences([view], query.fields, fixed))
        if (views?.length) component.views = views
        if (table.computed) {
            const computed = component.computed ?? []
            const merged = computed.map((item) => {
                const prior = table.computed?.find(({ field }) => field === item.field)
                return item.operation === "concat" && prior?.operation === "concat" && item.separator === undefined
                    ? { ...item, separator: prior.separator } : item
            })
            for (const item of table.computed) {
                if (item.operation === "status" && validateComputedReferences([...merged, item], query.fields, Boolean(query.lookup))) merged.push(item)
            }
            if (merged.length) component.computed = merged
        }
        if (!table.columns) continue
        const merged = new Map(component.columns?.map((column) => [column.field, column]))
        for (const { field, rules, hint, dictionary } of table.columns) {
            if ((!query.fields.includes(field) && !component.computed?.some((item) => item.field === field)) || (!rules && !hint && !dictionary)) continue
            const column: WorkspaceTableColumn = { field, ...merged.get(field) }
            if (hint && column.hint === undefined) column.hint = hint
            if (dictionary && !column.dictionary) column.dictionary = dictionary
            if (rules && !column.rules && validateFormatReferences([{ rules }], query.fields)) column.rules = rules
            if (Object.keys(column).length > 1) merged.set(field, column)
        }
        if (merged.size) component.columns = [...merged.values()]
    }
}
