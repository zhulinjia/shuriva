import type { DictionaryMapping, DictionaryProposal, SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import type { WorkspaceDocument, WorkspaceTableColumn } from "../../shared/schemas/workspace.js"
import type { InspectionTarget } from "../datasources/inspect-field.js"
import { dictionaryEligibility, dictionaryReuse } from "../datasources/dictionary-policy.js"
import type { DeliveryTarget } from "./schemas/delivery-target.js"
import type { GenerationScope } from "./generation-sources.js"
import type { InspectionInput } from "./schemas/field-inspection.js"
import type { Delivery } from "./schemas/delivery.js"

export type Dictionary = NonNullable<WorkspaceTableColumn["dictionary"]>
export type FieldTarget = InspectionTarget & { componentId?: string; output?: string; queryId?: string; prior?: Dictionary }
type Entry = Dictionary[number]
type Output = { table: Extract<WorkspaceDocument["components"][number], { type: "table" }>; field: string }
const clean = ({ value, label, color }: Entry): Entry => ({ value, label, ...(color && { color }) })
const keyOf = (target: InspectionTarget) => JSON.stringify([target.id, target.table, target.field])

function correct(entry: Entry, change: NonNullable<InspectionInput["correction"]>): Entry {
    const color = change.color === undefined ? entry.color : change.color
    return { value: entry.value, label: change.label ?? entry.label, ...(color && { color }) }
}

function sourceProposal(scope: GenerationScope, target: FieldTarget, saved: SourceDictionary, row: Entry,
    correction: NonNullable<InspectionInput["correction"]>): DictionaryProposal {
    const { label, color } = correction
    const { id, table, field, metadataRevision, fileRevision } = target
    return { sourceId: id, sourceName: scope.bindings.get(id)!.name, current: clean(row),
        request: { table, field, metadataRevision, fileRevision, change: { action: "edit", value: row.value,
            revision: saved.revision, binding: saved.binding, ...(label && { label }), ...(color !== undefined && { color }) } } }
}

// Keep source definitions outside the model's context and the proposal used for
// retries. A turn can only bind them to a checked, unambiguous physical output.
export class FieldDictionaries {
    readonly #saved = new Map<string, SourceDictionary>()
    readonly #pending = new Map<string, { target: FieldTarget; entries: DictionaryMapping[] }>()
    readonly #display = new Map<string, InspectionInput["display"]>()
    readonly #classified = new Map<string, NonNullable<InspectionInput["classification"]>>()
    readonly #needsTone = new Map<string, Set<Entry["value"]>>()
    readonly #used = new Map<string, NonNullable<Entry["color"]>[]>()
    proposal?: DictionaryProposal
    style?: Delivery["dictionaryStyle"]
    constructor(private readonly scope: GenerationScope) {}

    get pending() { return this.#pending.size > 0 }

    private choices(target: FieldTarget) {
        return this.scope.bindings.get(target.id)?.tables.find(t => t.name === target.table)
            ?.columns.find(c => c.name === target.field)?.enumValues
    }

    canReuse(ref: string, target: FieldTarget) {
        const saved = this.#saved.get(ref)
        return this.#display.get(ref) !== "refresh" &&
            (!saved || dictionaryReuse(saved, this.choices(target)) !== "incomplete")
    }

    async resolve(target: FieldTarget, input: InspectionInput, signal: AbortSignal) {
        const { targetRef, display, correction, classification } = input
        const info = this.scope.dictionaryInfo(target.id, target.table, target.field)
        if (!correction && info) {
            if (info.disabled) return "disabled"
            if (this.style === "original" || info.eligibility === "excluded" ||
                classification && dictionaryEligibility(classification) !== "recommended") return "skip"
            if (info.eligibility === "classify") {
                if (!classification) return "classify"
                this.#classified.set(targetRef, classification)
            }
        }
        const saved = await this.scope.dictionary(target, signal)
        if (saved) this.#saved.set(targetRef, saved)
        this.#display.set(targetRef, display)
        const local = target.prior ?? []
        if (correction) {
            const global = correction.scope === "source"
            const entries = global ? saved?.entries : local.length ? local : saved?.entries
            const matches = entries?.filter(item => String(item.value) === correction.current || item.label === correction.current)
            if (!entries || matches?.length !== 1 || saved?.disabled && (global || !local.length)) return "unknown"
            const item = matches[0]!
            if (global && saved) {
                this.proposal = sourceProposal(this.scope, target, saved, item, correction)
                return "proposal"
            }
            return entries.map(row => row === item ? correct(row, correction) : clean(row))
        }
        if (saved?.disabled) return "disabled"
        if (!saved?.entries.length || display === "refresh") return
        if (display === "distinct_colors") {
            const current = this.combine(targetRef, target, [])
            if (current === "collision") return current
            // Keep every pinned tone, including an explicit absence of color.
            // Only missing or colliding automatic tones need a model decision.
            const locked = new Set(saved.entries.filter(e => e.manualColor).map(e => e.value))
            const used = new Set(current.filter(e => locked.has(e.value)).flatMap(e => e.color ?? []))
            const missing = new Set<Entry["value"]>()
            for (const row of current) {
                if (locked.has(row.value)) continue
                if (!row.color || used.has(row.color)) missing.add(row.value)
                else used.add(row.color)
            }
            this.#used.set(targetRef, [...used])
            if (missing.size) {
                this.#needsTone.set(targetRef, missing)
                return
            }
        }
        if (!this.canReuse(targetRef, target)) return
        return this.combine(targetRef, target, [])
    }

    missing(ref: string, values: Entry["value"][]) {
        const saved = this.#saved.get(ref)
        if (!saved) return values
        return values.filter(value => !saved.removed.includes(value) &&
            (this.#needsTone.get(ref)?.has(value) || !saved.entries.some(e => e.value === value)))
    }

    usedColors(ref: string) {
        const existing = this.#saved.get(ref)?.entries
        return this.#used.get(ref) ?? existing?.flatMap(row => row.color ?? [])
    }

    combine(ref: string, target: FieldTarget, generated: Dictionary) {
        const saved = this.#saved.get(ref)
        const display = this.#display.get(ref)
        const entries = new Map<string, Entry>()
        for (const row of saved?.entries ?? []) entries.set(String(row.value), clean(row))
        for (const row of target.prior ?? []) {
            const key = String(row.value)
            if (entries.has(key) && entries.get(key)!.value !== row.value) return "collision"
            entries.set(key, clean(row))
        }
        for (const row of generated) {
            const key = String(row.value)
            const previous = entries.get(key)
            if (previous && previous.value !== row.value) return "collision"
            if (saved?.removed.includes(row.value)) continue
            const color = this.#needsTone.get(ref)?.has(row.value) || !saved || !previous ? row.color : previous.color
            entries.set(key, { value: row.value, label: previous?.label ?? row.label, ...(color && { color }) })
        }
        if (entries.size > 100) return "collision"
        return [...entries.values()].map(row => display === "labels" || this.style === "labels"
            ? { value: row.value, label: row.label } : row)
    }

    stage(ref: string, target: FieldTarget, generated: DictionaryMapping[]) {
        const saved = this.#saved.get(ref)
        const display = this.#display.get(ref)
        if (!saved || saved.disabled || display === "labels" || this.style || !generated.length) return
        const additions = generated.filter(item => !saved.removed.includes(item.value) &&
            !saved.entries.some(prior => prior.value === item.value) && !target.prior?.some(prior => prior.value === item.value))
        // A local edit never changes an existing source color. Only reuse a
        // generic repair when creating from the source's own unmodified palette.
        const repairs = target.componentId ? [] : generated.filter(item => item.color && this.#needsTone.get(ref)?.has(item.value))
        const entries = [...additions, ...repairs]
        if (entries.length && saved.entries.length + saved.removed.length + additions.length <= 100)
            this.#pending.set(ref, { target, entries })
    }

    async commit(bindings: Set<string>, signal: AbortSignal, check: () => void) {
        for (const [ref, { target, entries }] of this.#pending) {
            if (!bindings.has(ref)) continue
            await this.scope.extendDictionary(target, entries, signal, check, this.#classified.get(ref))
        }
    }

    async defaults(targets: Map<string, FieldTarget>, mappings: Map<string, Dictionary>, outputs: Map<string, Output[]>,
        signal: AbortSignal, goals: readonly DeliveryTarget[]) {
        if (this.style === "original") return
        const seen = new Set<string>()
        // Prioritize explicitly requested outputs within the existing limit. A
        // target may change the display of this copy, never its physical origin.
        const selected = new Map<string, DeliveryTarget[]>()
        for (const [ref, matches] of outputs) {
            if (matches.length !== 1) continue
            const { table, field } = matches[0]!
            const requests = goals.filter(g => (g.kind === "dictionary" || g.kind === "color") && g.intent !== "removed" &&
                g.componentId === table.id && g.field === field && (!g.queryId || g.queryId === table.queryId))
            if (requests.length) selected.set(ref, requests)
        }
        for (const ref of new Set([...selected.keys(), ...outputs.keys()])) {
            const matches = outputs.get(ref)!
            if (matches.length !== 1 || mappings.has(ref)) continue
            const { table, field } = matches[0]!
            const column = table.columns?.find(c => c.field === field)
            if (column?.hidden || column?.format || column?.rules?.length || column?.dictionary) continue
            const target = targets.get(ref)!
            const info = this.scope.dictionaryInfo(target.id, target.table, target.field)
            if (!info?.count || info.disabled || info.eligibility !== "recommended" || seen.size >= 5 || seen.has(keyOf(target))) continue
            seen.add(keyOf(target))
            const saved = await this.scope.dictionary(target, signal)
            if (!saved || saved.disabled) continue
            // Recompute against the authorized snapshot. A stale summary or a
            // failed refresh cannot certify that all choices were mapped.
            this.#saved.set(ref, saved)
            if (!this.canReuse(ref, target)) continue
            const entries = this.combine(ref, target, [])
            if (Array.isArray(entries) && entries.length) mappings.set(ref, entries)
            this.scope.assertScopeCurrent()
        }
        for (const [ref, requests] of selected) {
            const entries = mappings.get(ref)
            if (entries && requests.some(g => g.colors === "none") && !requests.some(g => g.colors === "distinct")) {
                mappings.set(ref, entries.map(({ value, label }) => ({ value, label })))
            }
        }
    }
}
