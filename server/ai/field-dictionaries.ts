import type { DictionaryMapping, DictionaryProposal, SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"
import type { InspectionTarget } from "../datasources/inspect-field.js"
import { dictionaryEligibility, dictionaryReuse } from "../datasources/dictionary-policy.js"
import type { GenerationScope } from "./generation-sources.js"
import type { InspectionInput } from "./schemas/field-inspection.js"

export type Dictionary = DictionaryMapping[]
export type FieldTarget = InspectionTarget & { componentId?: string; output?: string; queryId?: string }
type Entry = Dictionary[number]
const clean = ({ value, label, color }: Entry): Entry => ({ value, label, ...(color && { color }) })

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
    readonly #reusable = new Map<string, DictionaryMapping[]>()
    readonly #display = new Map<string, InspectionInput["display"]>()
    readonly #needsTone = new Map<string, Set<Entry["value"]>>()
    readonly #used = new Map<string, NonNullable<Entry["color"]>[]>()
    proposal?: DictionaryProposal
    constructor(private readonly scope: GenerationScope) {}

    private choices(target: FieldTarget) {
        return this.scope.bindings.get(target.id)?.tables.find(t => t.name === target.table)
            ?.columns.find(c => c.name === target.field)?.enumValues
    }

    canReuse(ref: string, target: FieldTarget) {
        const saved = this.#saved.get(ref)
        return this.#display.get(ref) !== "refresh" &&
            (!saved || dictionaryReuse(saved, this.choices(target)) !== "incomplete")
    }

    changesDisplay(ref: string, display: unknown) {
        return this.#display.has(ref) && display !== undefined && display !== (this.#display.get(ref) ?? "recommended")
    }

    async resolve(target: FieldTarget, input: InspectionInput, signal: AbortSignal) {
        // A retry that only changes the mode still needs the same completeness
        // guarantees. Never silently turn a failed refresh into snapshot reuse.
        const { targetRef, display = this.#display.get(targetRef), correction, classification } = input
        if (!correction) this.#display.set(targetRef, display)
        this.#reusable.delete(targetRef)
        this.#needsTone.delete(targetRef)
        this.#used.delete(targetRef)
        const info = this.scope.dictionaryInfo(target.id, target.table, target.field)
        if (!correction && info) {
            if (info.disabled) return "disabled"
            if (info.eligibility === "excluded" ||
                classification && dictionaryEligibility(classification) !== "recommended") return "skip"
            if (info.eligibility === "classify") {
                if (!classification) return "classify"
            }
        }
        const saved = await this.scope.dictionary(target, signal)
        if (saved) this.#saved.set(targetRef, saved)
        if (correction) {
            const global = correction.scope === "source"
            const entries = saved?.entries
            const matches = entries?.filter(item => String(item.value) === correction.current || item.label === correction.current)
            if (!entries || matches?.length !== 1 || saved?.disabled) return "unknown"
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
            const current = this.combine(targetRef, [])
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
        return this.combine(targetRef, [])
    }

    missing(ref: string, values: Entry["value"][]) {
        const saved = this.#saved.get(ref)
        // Display keys are strings. A differently typed spelling must not
        // resurrect a removal or expose a value before the conflict is known.
        const known = new Map<string, Entry["value"]>()
        for (const value of [...(saved?.removed ?? []), ...(saved?.entries ?? []).map(e => e.value)]) {
            const key = String(value)
            if (known.has(key) && known.get(key) !== value) return "collision"
            known.set(key, value)
        }
        if (values.some(value => known.has(String(value)) && known.get(String(value)) !== value)) return "collision"
        if (!saved) return values
        return values.filter(value => !saved.removed.includes(value) &&
            (this.#needsTone.get(ref)?.has(value) || !saved.entries.some(e => e.value === value)))
    }

    usedColors(ref: string) {
        const existing = this.#saved.get(ref)?.entries
        return this.#used.get(ref) ?? existing?.flatMap(row => row.color ?? [])
    }

    combine(ref: string, generated: Dictionary) {
        const saved = this.#saved.get(ref)
        const display = this.#display.get(ref)
        const entries = new Map<string, Entry>()
        for (const row of saved?.entries ?? []) entries.set(String(row.value), clean(row))
        for (const row of generated) {
            const key = String(row.value)
            const previous = entries.get(key)
            if (previous && previous.value !== row.value) return "collision"
            if (saved?.removed.includes(row.value)) continue
            const color = this.#needsTone.get(ref)?.has(row.value) || !saved || !previous ? row.color : previous.color
            entries.set(key, { value: row.value, label: previous?.label ?? row.label, ...(color && { color }) })
        }
        if (entries.size > dictionaryLimits.capacity) return "collision"
        return [...entries.values()].map(row => display === "labels"
            ? { value: row.value, label: row.label } : row)
    }

    stage(ref: string, target: FieldTarget, generated: DictionaryMapping[]) {
        const saved = this.#saved.get(ref)
        const display = this.#display.get(ref)
        if (!saved || saved.disabled || display === "labels" || !generated.length) return
        const additions = generated.filter(item => !saved.removed.includes(item.value) &&
            !saved.entries.some(prior => prior.value === item.value))
        // A local edit never changes an existing source color. Only reuse a
        // generic repair when creating from the source's own unmodified palette.
        const repairs = target.componentId ? [] : generated.filter(item => item.color && this.#needsTone.get(ref)?.has(item.value))
        const entries = [...additions, ...repairs]
        if (entries.length && saved.entries.length + saved.removed.length + additions.length <= dictionaryLimits.capacity)
            this.#reusable.set(ref, entries)
    }

    distinctColors(ref: string) { return this.#display.get(ref) === "distinct_colors" }

    reusableEntries(ref: string) { return this.#reusable.get(ref) }

    fits(ref: string, missing: Entry["value"][]) {
        const saved = this.#saved.get(ref)
        if (!saved) return true
        const additions = missing.filter(value => !saved.entries.some(e => e.value === value))
        return saved.entries.length + saved.removed.length + additions.length <= dictionaryLimits.capacity
    }

}
