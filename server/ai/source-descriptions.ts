import { createHmac, randomBytes } from "node:crypto"
import { autoAllowsAiValues } from "../../shared/datasource-metadata.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { datasourcePreferencesSchema, METADATA_REQUEST_BODY_BYTES, type DatasourcePreferences, type DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import type { DescriptionBatchRequest, DescriptionBatchResult, DescriptionTable } from "../../shared/schemas/source-descriptions.js"
import { missingDescriptions } from "../datasources/ai-metadata.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { defaultDescriptionLimits, type AssistantLimits } from "./assistant-limits.js"
import { checkedSlotValues, generatePrivate } from "./private-generation.js"
import { rejectedInput, rejectionFeedback, parseToolInput } from "./validation-feedback.js"
import { TurnBudget } from "./model-budget.js"
import { DictionaryBatches, dictionaryCandidates, supportsMapping } from "./source-dictionary-batches.js"
import type { DictionaryGenerator } from "./schemas/source-dictionary.js"
import { DESCRIPTION_BATCH_SIZE, DESCRIPTION_TEXT_LIMIT, generatedDescriptionsSchema, type DescriptionGenerator, type DescriptionTarget, type GeneratedDescription } from "./schemas/source-descriptions.js"

type Sources = Pick<DatasourceService, "describe" | "getPublic" | "isScopeCurrent" | "updateMetadata">
type Model = { version: string; generate: DescriptionGenerator; dictionary?: DictionaryGenerator }
type Options = Pick<DescriptionBatchRequest, "reanalyze" | "dictionaries"> & {
    session?: string
    dictionaryField?: string
}
type ColumnNote = DatasourcePreferences["tables"][number]["columns"][number]

const emptyCounts = { fields: 0, tables: 0, analyzed: 0, sensitive: 0, uncertain: 0, autoEnabled: 0 }

async function requestDescriptions(generate: DescriptionGenerator, targets: DescriptionTarget[], current: () => void,
    signal: AbortSignal, budget: TurnBudget) {
    try {
        return await generatePrivate("fill_descriptions", {
            request(validation) {
                current()
                budget.begin({ targets, validation })
                return generate(targets, signal, bytes => {
                    current()
                    if (bytes > budget.limits.promptKiB * 1024) budget.stop("context")
                    budget.reserve(bytes)
                }, validation, { onTokens: usage => budget.tokens(usage), maxOutputTokens: budget.remainingOutputTokens })
            },
            validate(raw) {
                const parsed = parseToolInput(generatedDescriptionsSchema, raw)
                if (!parsed.success) throw rejectedInput(parsed.validation)
                checkedSlotValues(targets.map(t => t.index),
                    parsed.data.descriptions.map(({ index, text }) => [index, text.trim()]), "descriptions", "index", true)
                for (const [position, entry] of parsed.data.descriptions.entries()) {
                    if ((entry.analysis !== undefined) !== (targets[entry.index - 1]?.field !== undefined))
                        throw rejectedInput([{ code: "invalid_type", path: ["descriptions", position, "analysis"],
                            stage: "contract", reason: "字段必须填写分析，表说明不填写分析。" }])
                }
                return new Map(parsed.data.descriptions.map(entry => [entry.index, entry]))
            },
            recheck: current,
        }, budget)
    } catch (error) {
        const issue = rejectionFeedback(error)?.[0]
        if (!issue) throw error
        throw new ServiceError("upstream_failure", "模型生成的说明未通过校验，本批未保存。" + issue.reason, "ai_invalid_response")
    }
}

function prepareDescriptions(preferences: DatasourcePreferences, targets: DescriptionTarget[], reanalyze?: boolean) {
    const next = structuredClone(preferences)
    const tables = new Map(next.tables.map(table => [table.name, table]))
    const pending = new Map<DescriptionTarget, ColumnNote>()
    for (const target of targets) {
        let table = tables.get(target.table)
        if (!table) {
            table = { name: target.table, description: "", columns: [] }
            tables.set(target.table, table)
            next.tables.push(table)
        }
        if (target.field === undefined) {
            pending.set(target, table)
        } else {
            let column = table.columns.find(column => column.name === target.field)
            if (!column) {
                column = { name: target.field, description: "" }
                table.columns.push(column)
            }
            pending.set(target, column)
        }
    }
    const result = datasourcePreferencesSchema.safeParse(next)
    if (!result.success) throw new ServiceError("invalid_input", "说明数量或标识符已超出数据源配置限制。")
    // Reserve the worst JSON encoding of this batch and room for a later manual edit before billing.
    const batchBytes = pending.size * (3 * DESCRIPTION_TEXT_LIMIT * 6 + 128)
    if (Buffer.byteLength(JSON.stringify(next)) + batchBytes > METADATA_REQUEST_BODY_BYTES - 32 * 1024)
        throw new ServiceError("invalid_input", "说明接近配置大小上限，已停止自动补全，保留手动编辑空间。")
    return (byIndex: Map<number, GeneratedDescription>) => {
        const counts = { ...emptyCounts }
        for (const [target, note] of pending) {
            const entry = byIndex.get(target.index)
            if (!entry) throw aiFailure("ai_invalid_response")
            if (!target.preserveDescription) {
                note.description = entry.text.trim()
                note.origin = "ai"
                if (target.field === undefined) counts.tables++
                else counts.fields++
            }
            if (target.field === undefined) continue
            if (!entry.analysis) throw aiFailure("ai_invalid_response")
            // Backfilling missing dictionary eligibility alone must not lift an
            // existing restriction. Explicit reanalysis can revisit sensitivity.
            const prior = note.analysis
            const analysis = !reanalyze && prior && prior.sensitivity !== "normal" && entry.analysis.sensitivity === "normal"
                ? { ...prior, dictionary: entry.analysis.dictionary } : entry.analysis
            const { sensitivity } = analysis
            const grant = fieldPolicy(tablePolicy(next.access, target.table), target.field)
            if (grant?.permissionOrigin === "auto") {
                grant.allowAiValues = autoAllowsAiValues(analysis)
                if (grant.allowAiValues) counts.autoEnabled++
            }
            note.analysis = analysis
            counts.analyzed++
            if (sensitivity !== "normal") counts[sensitivity]++
        }
        return { next, counts }
    }
}

export class SourceDescriptions {
    readonly #active = new Set<string>()
    readonly #cursorKey = randomBytes(32)
    readonly #dictionaries = new DictionaryBatches()
    constructor(private readonly sources: Sources, private readonly model: () => Model,
        private readonly limits: AssistantLimits = defaultDescriptionLimits) {}

    async fill(id: string, cursor: string | undefined, assertSession: () => void, request: AbortSignal,
        table?: DescriptionTable, options: Options = {}): Promise<DescriptionBatchResult> {
        if (this.#active.has(id)) throw new ServiceError("conflict", "该数据源正在补全说明，请稍后刷新。")
        if (this.#active.size >= 3) throw new ServiceError("rate_limited", "正在处理其他数据源，请稍后再试。")
        this.#active.add(id)
        const signal = AbortSignal.any([request, AbortSignal.timeout(this.limits.timeoutSeconds * 1000)])
        try {
            return await this.batch(id, cursor, assertSession, signal, table, options)
        } catch (error) {
            if (signal.aborted) throw cancellationFailure(signal)
            throw error
        } finally {
            this.#active.delete(id)
        }
    }

    private async batch(id: string, cursor: string | undefined, assertSession: () => void, signal: AbortSignal,
        table: DescriptionTable | undefined, options: Options) {
        assertSession()
        const source = this.sources.getPublic(id)
        if (!source) throw new ServiceError("not_found", "数据源不存在，请刷新列表。")
        if (isApiEngine(source.engine)) throw new ServiceError("invalid_input", "接口说明请在数据源的接口配置中编辑。")
        if (options.dictionaryField !== undefined && !table) throw aiFailure("ai_source_scope_changed")
        const schema = await this.sources.describe(id, signal)
        const { preferences, fileRevision, warnings } = schema
        if (warnings.some(w => w.code === "details_unavailable"))
            throw new ServiceError("unavailable", "暂时无法核对数据库注释，请稍后重试。")
        const partialSchema = warnings.some(w => w.code === "tables_truncated" || w.code === "columns_truncated")
        if (table && !cursor && (table.revision !== preferences.revision || table.fileRevision !== fileRevision))
            throw aiFailure("ai_source_scope_changed")
        const offset = cursor ? Number(cursor.split(":")[0]) : 0
        const page = (latest: DatasourceSchema) => {
            const result = missingDescriptions(latest, id, source.engine, DESCRIPTION_BATCH_SIZE, table?.name, options.reanalyze, offset)
            const { targets } = result
            while (targets.length > 1 && Buffer.byteLength(JSON.stringify(targets)) > this.limits.promptKiB * 1024 - 4096)
                targets.pop()
            return result
        }
        const { total, targets, structure, eligible } = page(schema)
        if (table && !eligible) throw new ServiceError("forbidden", "本表没有可读字段，请核对字段权限。")
        if (!total && cursor && !options.dictionaries) throw aiFailure("ai_source_scope_changed")
        const candidates = (notes: DatasourcePreferences) => dictionaryCandidates(schema, notes, table?.name, options.dictionaryField)
        const pending = !total && !options.dictionaries ? candidates(preferences) : undefined
        if (pending && !pending.length) return { ...emptyCounts, remaining: 0, partialSchema }
        const merge = total && !options.dictionaries ? prepareDescriptions(preferences, targets, options.reanalyze) : undefined
        const { generate, version, dictionary } = this.model()
        const stamp = (revision: number, skipped: number) => skipped + ":" + createHmac("sha256", this.#cursorKey)
            .update(JSON.stringify([id, revision, fileRevision, structure, version, table?.name,
                table?.revision, table?.fileRevision, !!options.reanalyze, options.session, options.dictionaryField, skipped])).digest("hex")
        const current = () => {
            signal.throwIfAborted()
            assertSession()
            if (!this.sources.isScopeCurrent(id, preferences.revision, fileRevision)) throw aiFailure("ai_source_scope_changed")
            if (this.model().version !== version) throw new ServiceError("conflict", "默认模型已更改，请重新开始补全。")
        }
        if (options.dictionaries) {
            if (!dictionary || !supportsMapping(this.sources)) throw aiFailure("ai_source_scope_changed")
            const target = { id, engine: source.engine, metadataRevision: preferences.revision, fileRevision, structure }
            const batch = await this.#dictionaries.next(this.sources, target, stamp(preferences.revision, 0),
                cursor, dictionary, signal, current)
            return { ...emptyCounts, ...batch, partialSchema }
        }
        if (cursor && cursor !== stamp(preferences.revision, offset)) throw aiFailure("ai_source_scope_changed")
        const issue = (saved: DatasourcePreferences) => {
            if (!dictionary || !supportsMapping(this.sources)) return
            const items = pending ?? candidates(saved)
            const rotation = createHmac("sha256", this.#cursorKey).update(JSON.stringify([
                id, options.session, table?.name, options.dictionaryField, structure, fileRevision,
            ])).digest("hex")
            if (items.length) return this.#dictionaries.start(id, stamp(saved.revision, 0), rotation, items, this.limits)
        }
        if (!merge) return { ...emptyCounts, remaining: 0, partialSchema, ...issue(preferences) }
        const descriptions = await requestDescriptions(generate, targets, current, signal, new TurnBudget(this.limits))
        const { next, counts } = merge(descriptions)
        const saved = await this.sources.updateMetadata(id, next, current, latest => {
            // Database comments can change independently of the stored metadata revision.
            const check = page(latest)
            if (latest.warnings.some(w => w.code === "details_unavailable") || check.structure !== structure ||
                JSON.stringify(check.targets) !== JSON.stringify(targets))
                throw aiFailure("ai_source_scope_changed")
        }, "analysis")
        const remaining = total - targets.length
        const skipped = options.reanalyze ? offset + counts.analyzed : 0
        return { ...counts, remaining, partialSchema, ...(remaining ? { cursor: stamp(saved.revision, skipped) } : issue(saved)) }
    }
}
