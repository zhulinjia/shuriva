import { randomBytes } from "node:crypto"
import { dictionaryLimits } from "../../shared/dictionary-limits.js"
import type { DatasourcePreferences, DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { DictionaryMapping } from "../../shared/schemas/source-dictionary.js"
import type { DescriptionBatchResult } from "../../shared/schemas/source-descriptions.js"
import { inspectField, type InspectionTarget } from "../datasources/inspect-field.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import type { AssistantLimits } from "./assistant-limits.js"
import { aiFailure } from "./failure.js"
import { TurnBudget } from "./model-budget.js"
import { checkedSlotValues, generatePrivate } from "./private-generation.js"
import { generatedDictionarySchema, type DictionaryGenerator, type DictionaryInput } from "./schemas/source-dictionary.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"

type Services = Pick<DatasourceService, "describe" | "isScopeCurrent" | "execute" | "readDictionary" | "dictionaryCurrent" | "mergeDictionary">
type Candidate = Pick<DictionaryInput, "table" | "field" | "businessRole"> & { position: number; known: boolean }
type Plan = { cursor: string; scope: string; rotation: string; budget: TurnBudget; candidates: Candidate[]; deferred: number; valuesRemaining: number }
type Target = InspectionTarget & { structure: string }
// Automatic analysis has no model-selected extended probe. Keep every field
// within the ordinary ceiling and all continuations within one turn.
const maxFields = Math.min(dictionaryLimits.fields, Math.floor(dictionaryLimits.turnValues / dictionaryLimits.distinct))
const cursor = (position: number) => position + ":" + randomBytes(32).toString("hex")

export function dictionaryCandidates(schema: DatasourceSchema, preferences: DatasourcePreferences, table?: string, field?: string) {
    const notes = new Map(preferences.tables.map(t => [t.name, t.columns]))
    const access = new Map(preferences.access.tables.map(t => [t.name, t.columns]))
    const candidates: Candidate[] = []
    const summaries = new Map(schema.dictionaries?.map(d => [JSON.stringify([d.table, d.field]), d]))
    for (const t of schema.tables) {
        if (table !== undefined && table !== t.name) continue
        const allowed = new Set(access.get(t.name)?.filter(c => c.allowAiValues).map(c => c.name))
        const analysis = new Map(notes.get(t.name)?.map(c => [c.name, c.analysis]))
        for (const column of t.columns) {
            if (!allowed.has(column.name) || field !== undefined && column.name !== field) continue
            const decision = analysis.get(column.name)
            if (!decision?.dictionary || decision.sensitivity !== "normal") continue
            const summary = summaries.get(JSON.stringify([t.name, column.name]))
            if (summary?.disabled) continue
            candidates.push({ table: t.name, field: column.name, businessRole: decision.businessRole,
                position: candidates.length, known: !!summary })
        }
    }
    return candidates
}

async function generateMappings(generate: DictionaryGenerator, input: DictionaryInput,
    signal: AbortSignal, current: () => void, plan: Plan) {
    const { budget } = plan
    const charge = () => {
        if (input.values.length > plan.valuesRemaining) throw aiFailure("ai_tool_budget_exhausted")
        plan.valuesRemaining -= input.values.length
    }
    return generatePrivate("fill_dictionary", {
        request(validation) {
            current()
            charge()
            let sent = false
            budget.begin({ input, validation })
            return generate(input, signal, bytes => {
                current()
                if (bytes > budget.limits.promptKiB * 1024) budget.stop("context")
                if (sent) charge()
                sent = true
                budget.reserve(bytes)
            }, validation, { onTokens: usage => budget.tokens(usage), maxOutputTokens: budget.remainingOutputTokens })
        },
        validate(raw) {
            const parsed = parseToolInput(generatedDictionarySchema, raw)
            if (!parsed.success) throw rejectedInput(parsed.validation)
            const { mappings } = parsed.data
            checkedSlotValues(input.values.map(v => v.index), mappings.map(m => [m.index, m.label ?? ""]), "mappings", "index", true)
            const result: DictionaryMapping[] = []
            for (const { index, label, color } of mappings) {
                if (label !== null) result.push({ value: input.values[index - 1]!.value, label, ...(color && { color }) })
            }
            return result
        },
        recheck: current,
    }, budget)
}

async function fillField(sources: Services, target: Target, businessRole: string, generate: DictionaryGenerator,
    signal: AbortSignal, check: () => void, plan: Plan) {
    if (!plan.valuesRemaining) return false
    const prior = await sources.readDictionary(target, signal)
    if (prior.disabled || prior.entries.length + prior.removed.length >= dictionaryLimits.capacity) return false
    const current = () => {
        check()
        if (!sources.dictionaryCurrent(target, prior)) throw aiFailure("ai_source_scope_changed")
    }
    current()
    const read = await inspectField(sources, target, signal, target.structure)
    current()
    if (read.status === "scope_changed") throw aiFailure("ai_source_scope_changed")
    if (read.status !== "success") return false
    // Never re-submit existing labels, removed entries or their original values.
    // Keep a type change from matching an existing key by string coercion.
    const known = new Map([...prior.entries.map(e => e.value), ...prior.removed].map(v => [String(v), v]))
    if (read.values.some(v => known.has(String(v)) && known.get(String(v)) !== v)) return false
    const missing = read.values.filter(value => !known.has(String(value)))
    if (!missing.length || missing.length + known.size > dictionaryLimits.capacity) return false
    const additions = await generateMappings(generate, {
        table: target.table, field: target.field, businessRole,
        usedColors: [...new Set(prior.entries.flatMap(e => e.color ?? []))],
        values: missing.map((value, i) => ({ index: i + 1, value })),
    }, signal, current, plan)
    if (!additions.length) return false
    const saved = await sources.mergeDictionary(target, prior, additions, signal, current)
    return saved.revision !== prior.revision
}

// A one-use continuation carries no records. All fields selected by one explicit
// analysis share the request, token, byte and wall-time limits, including retries.
export class DictionaryBatches {
    readonly #plans = new Map<string, Plan>()
    readonly #positions = new Map<string, number>()

    start(id: string, scope: string, rotation: string, candidates: Candidate[], limits: AssistantLimits) {
        for (const [key, plan] of this.#plans) {
            if (plan.budget.deadline <= performance.now()) this.#plans.delete(key)
        }
        const budget = new TurnBudget({ ...limits, modelRequests: Math.min(limits.modelRequests ?? Infinity, maxFields * 2) })
        // Missing definitions go first on the initial run. Subsequent runs
        // rotate even past empty or untranslatable fields, so none starve.
        const offset = this.#positions.get(rotation)
        const queue = offset === undefined ? candidates.sort((a, b) => Number(a.known) - Number(b.known))
            : candidates.slice(offset).concat(candidates.slice(0, offset))
        const queued = queue.slice(0, Math.min(limits.toolCalls ?? Infinity, maxFields))
        const dictionaryCursor = cursor(0)
        this.#plans.set(id, { cursor: dictionaryCursor, scope, rotation, budget, candidates: queued,
            deferred: candidates.length - queued.length, valuesRemaining: dictionaryLimits.turnValues })
        return { dictionaryCursor }
    }

    async next(sources: Services, target: Omit<Target, "table" | "field">, scope: string, token: string | undefined,
        generate: DictionaryGenerator, signal: AbortSignal, check: () => void): Promise<Pick<DescriptionBatchResult, "remaining" | "cursor" | "dictionaries">> {
        const plan = this.#plans.get(target.id)
        if (!plan || plan.cursor !== token || plan.scope !== scope) throw aiFailure("ai_source_scope_changed")
        this.#plans.delete(target.id)
        const { budget, candidates } = plan
        const left = Math.floor(budget.deadline - performance.now())
        if (left < 1) throw aiFailure("ai_timeout")
        const active = AbortSignal.any([signal, AbortSignal.timeout(left)])
        const current = () => {
            check()
            if (active.aborted) throw aiFailure("ai_timeout")
        }
        const { table, field, businessRole, position } = candidates[0]!
        let generated = 0
        try {
            current()
            if (await fillField(sources, { ...target, table, field }, businessRole, generate, active, current, plan)) generated++
        } catch (error) {
            current()
            if (!(error instanceof ServiceError) || error.reason === "ai_source_scope_changed" ||
                error.code !== "upstream_failure" && error.code !== "unavailable") throw error
        }
        current()
        this.#positions.delete(plan.rotation)
        this.#positions.set(plan.rotation, position + 1)
        if (this.#positions.size > 128) this.#positions.delete(this.#positions.keys().next().value!)
        candidates.shift()
        if (!budget.remainingRequests || budget.stopped && budget.stopped !== "repairs") {
            plan.deferred += candidates.length
            candidates.length = 0
        }
        const remaining = candidates.length
        if (remaining) {
            plan.cursor = cursor(maxFields - remaining)
            this.#plans.set(target.id, plan)
        }
        const skipped = 1 - generated + (remaining ? 0 : plan.deferred)
        return { remaining, ...(remaining && { cursor: plan.cursor }), dictionaries: { generated, skipped } }
    }
}

export function supportsMapping(sources: Partial<Services>): sources is Services {
    return !!sources.readDictionary && !!sources.dictionaryCurrent && !!sources.mergeDictionary && !!sources.execute
}
