import { createHash } from "node:crypto"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { datasourcePreferencesSchema, type DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import type { DescriptionBatchResult, DescriptionTable } from "../../shared/schemas/source-descriptions.js"
import { missingDescriptions } from "../datasources/ai-metadata.js"
import type { DatasourceService } from "../datasources/service.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import { ServiceError } from "../errors.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { defaultAssistantLimits, type AssistantLimits } from "./assistant-limits.js"
import { TurnBudget } from "./model-budget.js"
import { DESCRIPTION_BATCH_SIZE, generatedDescriptionsSchema, type DescriptionCorrection, type DescriptionGenerator, type DescriptionTarget } from "./schemas/source-descriptions.js"

type Sources = Pick<DatasourceService, "describe" | "getPublic" | "isScopeCurrent" | "updateMetadata">
type Model = { version: string; generate: DescriptionGenerator }

function checkDescriptions(targets: DescriptionTarget[], output: unknown): Map<number, string> | DescriptionCorrection {
    const parsed = generatedDescriptionsSchema.safeParse(output)
    if (!parsed.success) {
        const field = parsed.error.issues[0]?.path.at(-1)
        return {
            code: "invalid_response",
            path: field === "text" ? "descriptions.text" : field === "index" ? "descriptions.index" : "descriptions",
            reason: "通过 fill_descriptions 返回全部目标，每个编号一次，说明为 1 至 160 字的单行文本。",
        }
    }
    const byIndex = new Map<number, string>()
    const duplicate = new Set<number>()
    for (const { index, text } of parsed.data.descriptions) {
        if (byIndex.has(index)) duplicate.add(index)
        byIndex.set(index, text)
    }
    const missing = targets.filter(t => !byIndex.has(t.index)).map(t => t.index)
    if (missing.length || duplicate.size || byIndex.size !== targets.length) return {
        code: "invalid_indices", path: "descriptions.index", missing,
        duplicate: targets.filter(t => duplicate.has(t.index)).map(t => t.index),
        reason: "编号与目标不一致。请完整重交本批，只用 targets 中的编号，每个编号一次。",
    }
    return byIndex
}

async function requestDescriptions(generate: DescriptionGenerator, targets: DescriptionTarget[], current: () => void,
    signal: AbortSignal, budget: TurnBudget) {
    let correction: DescriptionCorrection | undefined
    for (;;) {
        current()
        budget.begin({ targets, correction })
        let output: unknown
        try {
            output = await generate(targets, signal, bytes => {
                current()
                if (bytes > budget.limits.promptKiB * 1024) budget.stop("context")
                budget.reserve(bytes)
            }, correction)
        } catch (error) {
            if (!(error instanceof ServiceError && error.reason === "ai_invalid_response")) throw error
        }
        current()
        const checked = checkDescriptions(targets, output)
        if (checked instanceof Map) return checked
        if (JSON.stringify(checked) !== JSON.stringify(correction)) budget.advanced()
        if (budget.stalled() || !budget.correct()) throw new ServiceError("upstream_failure",
            checked.code === "invalid_indices" ? "模型返回的说明编号重复、缺失或超出范围，本批未保存。" : "模型未按要求返回完整的单行说明，本批未保存。",
            "ai_invalid_response")
        correction = checked
    }
}

function mergeDescriptions(preferences: DatasourcePreferences, targets: DescriptionTarget[], byIndex: Map<number, string>) {
    const next = structuredClone(preferences)
    const tables = new Map(next.tables.map(table => [table.name, table]))
    let fields = 0
    for (const target of targets) {
        const description = byIndex.get(target.index)
        if (!description) throw aiFailure("ai_invalid_response")
        let table = tables.get(target.table)
        if (!table) {
            table = { name: target.table, description: "", columns: [] }
            tables.set(target.table, table)
            next.tables.push(table)
        }
        if (target.field === undefined) {
            table.description = description
            table.origin = "ai"
        } else {
            const column = table.columns.find(column => column.name === target.field)
            if (column) {
                column.description = description
                column.origin = "ai"
            } else table.columns.push({ name: target.field, description, origin: "ai" })
            fields++
        }
    }
    const result = datasourcePreferencesSchema.safeParse(next)
    if (!result.success) throw new ServiceError("invalid_input", "说明数量或标识符已超出数据源配置限制。")
    // A generated configuration must remain editable through PUT /metadata.
    if (Buffer.byteLength(JSON.stringify(result.data)) > DEFAULT_REQUEST_BODY_BYTES - 32 * 1024)
        throw new ServiceError("invalid_input", "说明接近配置大小上限，已停止自动补全，保留手动编辑空间。")
    return { next: result.data, fields }
}

export class SourceDescriptions {
    readonly #active = new Set<string>()
    constructor(private readonly sources: Sources, private readonly model: () => Model,
        private readonly limits: AssistantLimits = defaultAssistantLimits) {}

    async fill(id: string, cursor: string | undefined, assertSession: () => void, request: AbortSignal, table?: DescriptionTable): Promise<DescriptionBatchResult> {
        if (this.#active.has(id)) throw new ServiceError("conflict", "该数据源正在补全说明，请稍后刷新。")
        if (this.#active.size >= 3) throw new ServiceError("rate_limited", "正在处理其他数据源，请稍后再试。")
        this.#active.add(id)
        const signal = AbortSignal.any([request, AbortSignal.timeout(this.limits.timeoutSeconds * 1000)])
        try {
            return await this.batch(id, cursor, assertSession, signal, table)
        } catch (error) {
            if (signal.aborted) throw cancellationFailure(signal)
            throw error
        } finally {
            this.#active.delete(id)
        }
    }

    private async batch(id: string, cursor: string | undefined, assertSession: () => void, signal: AbortSignal, table?: DescriptionTable) {
        assertSession()
        const source = this.sources.getPublic(id)
        if (!source) throw new ServiceError("not_found", "数据源不存在，请刷新列表。")
        if (isApiEngine(source.engine)) throw new ServiceError("invalid_input", "接口说明请在数据源的接口配置中编辑。")
        const schema = await this.sources.describe(id, signal)
        const { preferences, fileRevision, warnings } = schema
        if (warnings.some(w => w.code === "details_unavailable"))
            throw new ServiceError("unavailable", "暂时无法核对数据库注释，请稍后重试。")
        const partialSchema = warnings.some(w => w.code === "tables_truncated" || w.code === "columns_truncated")
        if (table && !cursor && (table.revision !== preferences.revision || table.fileRevision !== fileRevision))
            throw aiFailure("ai_source_scope_changed")
        const { total, targets, structure, eligible } = missingDescriptions(schema, id, source.engine, DESCRIPTION_BATCH_SIZE, table?.name)
        if (table && !eligible) throw new ServiceError("forbidden", "本表没有已授权、可读且未脱敏的字段，请核对 AI 范围和权限。")
        if (!total && cursor) throw aiFailure("ai_source_scope_changed")
        if (!total) return { tables: 0, fields: 0, remaining: 0, partialSchema }
        const { generate, version } = this.model()
        const stamp = (revision: number) => createHash("sha256")
            .update(JSON.stringify([id, revision, fileRevision, structure, version, table?.name])).digest("hex")
        if (cursor && cursor !== stamp(preferences.revision)) throw aiFailure("ai_source_scope_changed")
        const current = () => {
            signal.throwIfAborted()
            assertSession()
            if (!this.sources.isScopeCurrent(id, preferences.revision, fileRevision)) throw aiFailure("ai_source_scope_changed")
            if (this.model().version !== version) throw new ServiceError("conflict", "默认模型已更改，请重新开始补全。")
        }
        const descriptions = await requestDescriptions(generate, targets, current, signal, new TurnBudget(this.limits))
        const { next, fields } = mergeDescriptions(preferences, targets, descriptions)
        const saved = await this.sources.updateMetadata(id, next, current, latest => {
            // Database comments can change independently of the stored metadata revision.
            const check = missingDescriptions(latest, id, source.engine, DESCRIPTION_BATCH_SIZE, table?.name)
            if (latest.warnings.some(w => w.code === "details_unavailable") || check.structure !== structure ||
                JSON.stringify(check.targets) !== JSON.stringify(targets))
                throw aiFailure("ai_source_scope_changed")
        })
        const remaining = total - targets.length
        return { fields, tables: targets.length - fields, remaining, partialSchema, ...(remaining ? { cursor: stamp(saved.revision) } : {}) }
    }
}
