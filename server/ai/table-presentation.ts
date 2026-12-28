import { isDeepStrictEqual } from "node:util"
import { reservedConditions, validateViewReferences } from "../../shared/schemas/workspace-blocks/table-views.js"
import type { RecordView } from "../../shared/schemas/workspace-blocks/record-view.js"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import { validateFormatReferences } from "../../shared/schemas/workspace-blocks/table-format.js"
import { editedLayoutSchema, type Proposal } from "./schemas/workspace-tool-input.js"

const publicProperties = new Set(["field", "label", "format", "precision", "currency", "scale", "timeZone",
    "width", "order", "pin", "hidden", "wrap", "align"])

export function publicColumns(columns?: WorkspaceTableColumn[]) {
    return columns?.map(column => Object.fromEntries(Object.entries(column).filter(([key]) => publicProperties.has(key))))
        .filter(item => Object.keys(item).length > 1)
}

export function publicRecordView(view: RecordView) {
    if (view.kind === "alert") return { kind: view.kind, valueField: view.valueField, operator: view.operator }
    if ((view.kind === "cards" || view.kind === "list") && view.sections) {
        const sections = view.sections.map(({ columns, fields }, index) => ({ titleRef: index + 1, columns, fields }))
        return { ...view, sections }
    }
    return view
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

// Work on copies so the checkpoint and tool history contain only the model's
// input. Unresolved references fail ordinary document / operation validation.
export function retainRecordTitles(proposal: Proposal, current: WorkspaceDocument) {
    const { candidate, mode } = proposal
    if (mode !== "operations" && mode !== "replace") return proposal
    const key = mode === "operations" ? "operations" : "components"
    const entries = candidate[key]
    if (!Array.isArray(entries)) return proposal
    const queries = mode === "operations" ? entries.flatMap((op: unknown) =>
        object(op) && op.type === "query.replace" ? [op.query] : []) : candidate.queries
    if (!Array.isArray(queries)) return proposal
    const restored = entries.map((entry: unknown) => {
        if (!object(entry)) return entry
        const patch = mode === "operations" ? entry.type === "component.update" && entry.changes : entry.type === "table" && entry
        if (!object(patch) || !patch.recordView) return entry
        const id = mode === "operations" ? entry.componentId : entry.id
        const prior = current.components.find(c => c.id === id)
        if (prior?.type !== "table" || (prior.recordView?.kind !== "cards" && prior.recordView?.kind !== "list")) return entry
        const saved = prior.recordView.sections
        if (!saved?.length || mode === "replace" && prior.queryId !== entry.queryId) return entry
        const query = queries.find((q: unknown) => object(q) && q.id === prior.queryId)
        if ((query || mode === "replace") && !isDeepStrictEqual(query, current.queries.find(q => q.id === prior.queryId))) return entry
        const view = editedLayoutSchema.safeParse(patch.recordView).data
        if (!view?.sections?.some(s => "titleRef" in s)) return entry
        const used = new Set<number>()
        const sections = view.sections.map(section => {
            if (!("titleRef" in section)) return section
            const { titleRef, ...rest } = section
            const original = saved[titleRef - 1]
            if (!original || used.has(titleRef)) return section
            used.add(titleRef)
            return { ...rest, title: original.title }
        })
        const updated = { ...patch, recordView: { ...view, sections } }
        return mode === "operations" ? { ...entry, changes: updated } : updated
    })
    return { ...proposal, candidate: { ...candidate, [key]: restored } }
}

// Whole-document proposals cannot echo private literals that were omitted from the model context.
export function retainPrivateColumns(before: WorkspaceDocument, next: WorkspaceDocument) {
    for (const component of next.components) {
        if (component.type !== "table") continue
        const table = before.components.find((item) => item.id === component.id)
        if (table?.type !== "table" || table.queryId !== component.queryId) continue
        const query = next.queries.find(({ id }) => id === table.queryId)
        const previous = before.queries.find(({ id }) => id === table.queryId)
        if (!query || !previous || query.datasourceId !== previous.datasourceId || query.table !== previous.table ||
            query.sql !== previous.sql) continue
        const fixed = reservedConditions(query.filters.length, component.controls)
        const views = table.views?.map((view) => ({
            ...view, columns: view.columns.filter(({ field }) => query.fields.includes(field)),
        })).filter((view) => view.columns.some((column) => !column.hidden) && validateViewReferences([view], query.fields, fixed))
        if (views?.length) component.views = views
        if (!table.columns) continue
        const merged = new Map(component.columns?.map((column) => [column.field, column]))
        for (const { field, rules, hint, group, dictionary, displayPlan } of table.columns) {
            if (!query.fields.includes(field) || (!rules && !hint && !group && !dictionary && !displayPlan)) continue
            const column: WorkspaceTableColumn = { field, ...merged.get(field) }
            if (displayPlan) column.displayPlan = displayPlan
            if (hint && column.hint === undefined) column.hint = hint
            if (group && column.group === undefined) column.group = group
            if (dictionary && !column.dictionary) column.dictionary = dictionary
            if (rules && !column.rules && validateFormatReferences([{ rules }], query.fields)) column.rules = rules
            if (Object.keys(column).length > 1) merged.set(field, column)
        }
        if (merged.size) component.columns = [...merged.values()]
    }
}
