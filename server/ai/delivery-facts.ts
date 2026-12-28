import { isDeepStrictEqual } from "node:util"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { recordEntryVisibility } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { recordVisibleFields, type RecordLayout } from "../../shared/schemas/workspace-blocks/record-view.js"
import { currencyDisplay, type TableFormatCondition, type TableFormatOptions } from "../../shared/schemas/workspace-blocks/table-format.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { matchTarget } from "./delivery-match.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
import { projectTarget } from "./targeted-edit.js"
import type { Turn } from "./turn-state.js"

type Proof = NonNullable<TaskProgress["items"][number]["evidence"]>[number]
type ColumnDisplay = Pick<TableFormatOptions, "format" | "timeZone" | "currency" | "scale" | "precision">
type Layout = Pick<RecordLayout, "titleField" | "subtitleField" | "statusField" | "emphasis"> & {
    sections: "inherited" | { columns: number; fields: string[] }[]
}
export type DeliveryFact = Proof & {
    ref: string
    type?: string
    chartType?: DeliveryTarget["chartType"]
    sourceId?: string
    entries?: number
    colored?: number
    distinct?: number
    layout?: Layout
    display?: ColumnDisplay
    displayChanged?: boolean
    change?: Exclude<DeliveryTarget["intent"], "present">
}
type Reviewer = Pick<Turn, "targetId"> & { candidates: Pick<Turn["candidates"], "reportTargets" | "recordForm" | "reviewBaseline"> }
type Descriptor = Omit<DeliveryFact, "ref" | "change" | "removed">
type Snapshot = { fact: Descriptor; local: unknown }

function layoutRole(view: RecordLayout, field: string): Proof["role"] {
    if (field === view.titleField) return "title"
    if (field === view.subtitleField) return "subtitle"
    if (field === view.statusField) return "status"
    return view.emphasis?.includes(field) ? "emphasis" : "section"
}

// Only expose options used by the active formatter. A column can retain
// settings from an earlier format. Keep defaults aligned with the renderer.
function columnDisplay(column: TableFormatOptions = {}, status = false): ColumnDisplay {
    const { format = status ? "badge" : "plain", scale = "unit", precision, timeZone = "UTC" } = column
    switch (format) {
        case "date": case "datetime": case "datetimeMinute":
            return { format, timeZone }
        case "currency": {
            const active = currencyDisplay(column)
            return { format, currency: active.currency, scale, precision: active.precision }
        }
        case "number": case "percent": case "progress":
            return { format, scale, ...(precision !== undefined && { precision }) }
        default:
            return { format }
    }
}

// "local" exists only to compare pre/post settings on this server. Never
// spread it into a model fact, log entry or persisted task proof.
function snapshot(turn: Reviewer, document: WorkspaceDocument, visible: ReadonlySet<string>, baseline: boolean) {
    const items = new Map<string, Snapshot>()
    function add(fact: Descriptor, local?: unknown) {
        const { componentId, kind, scope, controlId, field, role } = fact
        const slot = kind === "chart" ? [role, role === "series" && field] : kind === "metric" ? undefined : controlId ?? field
        const key = JSON.stringify([componentId, kind, scope, slot])
        items.set(key, { fact, local })
    }
    for (const component of document.components) {
        const componentId = component.id
        if (!visible.has(componentId) || component.type === "placeholder" || component.layout?.hidden) continue
        add({ kind: "component", componentId, type: component.type }, component)
        const query = document.queries.find(q => q.id === component.queryId)
        if (query) add({ kind: "query", componentId, queryId: query.id }, query)
        if ("pageFilters" in component) {
            for (const c of component.pageFilters ?? []) {
                add({ kind: "control", componentId, field: c.field, controlId: c.id, operator: c.operator, scope: "page" }, c)
            }
        }
        if (component.type === "chart") {
            const { chartType, xField, yField, series, splitBy } = component
            add({ kind: "chart", componentId, field: xField, role: "x", chartType }, component.xFormat)
            add({ kind: "chart", componentId, field: yField, role: "y", chartType }, component.valueFormat)
            for (const item of series ?? []) add({ kind: "chart", componentId, field: item.field, role: "series", chartType }, item)
            if (splitBy) add({ kind: "chart", componentId, field: splitBy, role: "splitBy", chartType })
        }
        if (component.type === "metric") add({ kind: "metric", componentId, field: component.field }, component)
        if (component.type === "count") add({ kind: "count", componentId }, component)
        if (component.type !== "table") continue
        const { form, targeted } = turn.candidates.recordForm(component, baseline)
        if (form) {
            if (targeted) {
                if ((form.updateEntry === "both" || form.updateEntry === "row") && recordEntryVisibility({ ...component, form }).row)
                    add({ kind: "rowEdit", componentId })
            } else if (form.standalone) add({ kind: form.standalone === "button" ? "insertButton" : "insertForm", componentId })
            else {
                const { toolbar, row } = recordEntryVisibility(component)
                if (form.operations.includes("insert")) add({ kind: "toolbarInsert", componentId })
                if (toolbar && form.operations.includes("delete")) add({ kind: "toolbarDelete", componentId })
                if (row && (form.updateEntry === "row" || form.updateEntry === "both")) add({ kind: "rowEdit", componentId })
                if (toolbar && (form.updateEntry === "toolbar" || form.updateEntry === "both")) add({ kind: "toolbarEdit", componentId })
            }
        }
        // An insert-only component never renders the rows or columns of the underlying query.
        if (form?.standalone) continue
        for (const c of component.controls ?? []) {
            add({ kind: "control", componentId, field: c.field, controlId: c.id, operator: c.operator, scope: "component" }, c)
        }
        const columns = new Map(component.columns?.map(c => [c.field, c]))
        const view = component.recordView
        const fields = recordVisibleFields(view, query?.fields.filter(field => !columns.get(field)?.hidden) ?? [])
        const layout = view?.kind === "cards" || view?.kind === "list"
        if (fields.length && layout) {
            const { titleField, subtitleField, statusField, emphasis } = view
            const sections = view.sections?.map(({ columns, fields }) => ({ columns, fields })) ?? "inherited"
            add({ kind: view.kind, componentId, layout: { titleField, subtitleField, statusField, emphasis, sections } }, view)
            if (view.sections?.length) add({ kind: "recordSections", componentId, entries: view.sections.length }, view.sections)
        }
        // Card rules receive only displayed, unreplaced values. A table can
        // also use non-displayed query outputs, but never a script target.
        const values = new Set(layout ? fields : query?.fields)
        for (const { target } of component.transforms ?? []) values.delete(target)
        if (layout) for (const column of columns.values()) {
            if (column.format === "maskedPhone" || column.displayPlan) values.delete(column.field)
        }
        const available = ({ field, compareField }: TableFormatCondition) =>
            (!field || values.has(field)) && (!compareField || values.has(compareField))
        for (const field of fields) {
            const column = columns.get(field)
            const binding = { componentId, field, ...(layout && { role: layoutRole(view, field) }) }
            const replaced = !values.has(field) || column?.format === "maskedPhone" || column?.displayPlan
            // Mappings can replace individual cells. Without row data, a
            // fallback formatter cannot demonstrate the requested display.
            const ordinary = (!view || layout) && !replaced && !column?.dictionary?.length && column?.format !== "dictionary"
            add({ kind: "column", ...binding, ...(ordinary && { display: columnDisplay(column, binding.role === "status") }) }, column)
            if (replaced) continue
            const dictionary = column?.dictionary ?? []
            const colors = dictionary.flatMap(entry => entry.color ? [entry.color] : [])
            if (dictionary.length) add({ kind: "dictionary", ...binding, entries: dictionary.length,
                colored: colors.length, distinct: new Set(colors).size }, dictionary)
            const rules = column?.rules?.filter(({ when, join }) =>
                join === "or" ? when.some(available) : when.every(available)) ?? []
            if (colors.length || rules.length) {
                const distinct = new Set([...colors, ...rules.map(r => r.color)]).size
                add({ kind: "color", ...binding, colored: colors.length + rules.length, distinct },
                    { colors: dictionary.map(({ value, color }) => ({ value, color })), rules })
            }
        }
    }
    return items
}

// Only the server's successful copy/borrow operation establishes provenance.
// Similar columns, layout or SQL alone cannot prove that an operation happened.
function reuseFact(draft: CandidateBlock, original: WorkspaceDocument, visible: ReadonlySet<string>): Omit<DeliveryFact, "ref"> | undefined {
    const reuse = draft.reuse
    if (!reuse || reuse.sourceId === reuse.targetId || !visible.has(reuse.sourceId) || !visible.has(reuse.targetId)) return
    const source = draft.document.components.find(c => c.id === reuse.sourceId)
    const target = draft.document.components.find(c => c.id === reuse.targetId)
    if (source?.type !== "table" || target?.type !== "table" || source.layout?.hidden || target.layout?.hidden) return
    const prior = original.components.find(c => c.id === target.id)
    if (reuse.kind === "copy") {
        if (prior || source.queryId === target.queryId || target.form || target.transforms?.length) return
        const query = draft.document.queries.find(q => q.id === source.queryId)
        const duplicate = draft.document.queries.find(q => q.id === target.queryId)
        if (!query || !isDeepStrictEqual({ ...query, id: target.queryId }, duplicate)) return
    } else if (prior?.type !== "table" || !target.recordView || target.recordView.kind !== source.recordView?.kind ||
        isDeepStrictEqual(prior.recordView, target.recordView) && isDeepStrictEqual(prior.columns, target.columns)) return
    return { kind: reuse.kind, componentId: target.id, sourceId: source.id, change: reuse.kind === "copy" ? "added" : "changed" }
}

// Losing the ability to render a feature does not remove its configuration.
function removedFrom(turn: Reviewer, document: WorkspaceDocument, fact: Descriptor) {
    const component = document.components.find(c => c.id === fact.componentId)
    if (!component || component.type === "placeholder" || component.layout?.hidden) return false
    if (component.type !== "table") return true
    if (fact.kind === "dictionary" || fact.kind === "color") {
        const column = component.columns?.find(c => c.field === fact.field)
        return fact.kind === "dictionary" ? !column?.dictionary?.length :
            !column?.dictionary?.some(entry => entry.color) && !column?.rules?.length
    }
    if (fact.kind === "rowEdit" || fact.kind === "toolbarEdit" || fact.kind === "toolbarDelete") {
        const { form } = turn.candidates.recordForm(component)
        if (fact.kind === "toolbarDelete") return !form?.operations.includes("delete")
        return !form?.updateEntry || form.updateEntry === (fact.kind === "rowEdit" ? "toolbar" : "row")
    }
    if (fact.kind === "cards" || fact.kind === "list") return component.recordView?.kind !== fact.kind
    if (fact.kind === "recordSections") {
        const view = component.recordView
        return !(view?.kind === "cards" || view?.kind === "list") || !view.sections?.length
    }
    return true
}

// Only show an explicitly requested removal. A hidden sibling, an omitted
// layout field, or a masked value must not reappear via the original document.
export function deliveryFacts(turn: Reviewer, draft: CandidateBlock, targets?: readonly DeliveryTarget[]) {
    const visible = turn.candidates.reportTargets(draft)
    // A restored, selected edit may carry page filters or form bindings
    // that were never present in the model's edit projection.
    const document = turn.targetId && visible.has(turn.targetId) && draft.mode === "edit"
        ? projectTarget(draft.document, turn.targetId).document : draft.document
    const current = snapshot(turn, document, visible, false)
    const original = draft.mode === "edit" ? turn.candidates.reviewBaseline() : undefined
    const priorScope = original && turn.candidates.reportTargets({ ...draft, document: original })
    const before = original && priorScope && snapshot(turn, original, new Set([...visible].filter(id => priorScope.has(id))), true)
    const facts = new Map<string, DeliveryFact>()
    function add(fact: Omit<DeliveryFact, "ref">) {
        const ref = "f" + (facts.size + 1)
        facts.set(ref, { ref, ...fact })
    }
    for (const [key, item] of current) {
        const previous = before?.get(key)
        const change = previous ? isDeepStrictEqual(previous, item) ? "preserved" : "changed"
            : before || draft.mode === "create" ? "added" : undefined
        const displayChanged = change === "changed" && item.fact.display && previous?.fact.display
            ? !isDeepStrictEqual(previous.fact.display, item.fact.display) : undefined
        add({ ...item.fact, change, ...(displayChanged !== undefined && { displayChanged }) })
    }
    const reuse = original && draft.reuse && priorScope?.has(draft.reuse.sourceId) && reuseFact(draft, original, visible)
    if (reuse) add(reuse)
    const removals = targets?.filter(t => t.intent === "removed")
    if (before && removals?.length) {
        const removed = new Map(facts)
        const bindings = new Map(Array.from(before.values()).flatMap(({ fact }) =>
            fact.kind === "query" ? [[fact.componentId, fact.queryId] as const] : []))
        const retained = new Set(Array.from(facts.values()).flatMap(f =>
            f.kind === "query" && bindings.get(f.componentId) === f.queryId ? [f.componentId] : []))
        for (const [key, { fact }] of before) {
            if (!retained.has(fact.componentId) || current.has(key) ||
                !removals.some(t => t.componentId === fact.componentId && t.kind === fact.kind)) continue
            if (!removedFrom(turn, document, fact)) continue
            const ref = "r" + (removed.size - facts.size + 1)
            removed.set(ref, { ref, ...proofOf(fact), removed: true, change: "removed" })
        }
        for (const target of removals) {
            const stillPresent = matchTarget({ ...target, intent: "present" }, facts)
            if (!stillPresent.issue || stillPresent.issue === "review_ambiguous") continue
            const [ref] = matchTarget(target, removed).refs
            if (ref) facts.set(ref, removed.get(ref)!)
        }
    }
    return facts
}

export function proofOf({ componentId, kind, field, controlId, queryId, scope, operator, role, removed }: Proof): Proof {
    return { componentId, kind, ...(field && { field }), ...(controlId && { controlId }), ...(queryId && { queryId }),
        ...(scope && { scope }), ...(operator && { operator }), ...(role && { role }), ...(removed && { removed }) }
}

export function matchesFact(proof: Proof, fact: DeliveryFact) {
    return proof.componentId === fact.componentId && proof.kind === fact.kind && proof.field === fact.field &&
        proof.controlId === fact.controlId && proof.queryId === fact.queryId && proof.scope === fact.scope &&
        proof.operator === fact.operator && proof.role === fact.role && proof.removed === fact.removed
}

export function hasProof(facts: ReadonlyMap<string, DeliveryFact>, proof: Proof) {
    for (const fact of facts.values()) if (matchesFact(proof, fact)) return true
    return false
}
