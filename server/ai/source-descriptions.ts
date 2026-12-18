import { createHash } from "node:crypto"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { datasourcePreferencesSchema, type DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import type { DescriptionBatchResult, DescriptionTable } from "../../shared/schemas/source-descriptions.js"
import { missingDescriptions } from "../datasources/ai-metadata.js"
import type { DatasourceService } from "../datasources/service.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import { ServiceError } from "../errors.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { DESCRIPTION_BATCH_SIZE, generatedDescriptionsSchema, type DescriptionGenerator, type DescriptionTarget } from "./schemas/source-descriptions.js"

type Sources = Pick<DatasourceService, "describe" | "getPublic" | "isScopeCurrent" | "updateMetadata">
type Model = { version: string; generate: DescriptionGenerator }

function mergeDescriptions(preferences: DatasourcePreferences, targets: DescriptionTarget[], output: unknown) {
    const parsed = generatedDescriptionsSchema.safeParse(output)
    if (!parsed.success || parsed.data.descriptions.length !== targets.length) throw aiFailure("ai_invalid_response")
    const byIndex = new Map(parsed.data.descriptions.map(item => [item.index, item.text]))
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
        } else {
            const column = table.columns.find(column => column.name === target.field)
            if (column) column.description = description
            else table.columns.push({ name: target.field, description })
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
    constructor(private readonly sources: Sources, private readonly model: () => Model) {}

    async fill(id: string, cursor: string | undefined, assertSession: () => void, request: AbortSignal, table?: DescriptionTable): Promise<DescriptionBatchResult> {
        if (this.#active.has(id)) throw new ServiceError("conflict", "该数据源正在补全说明，请稍后刷新。")
        if (this.#active.size >= 3) throw new ServiceError("rate_limited", "正在处理其他数据源，请稍后再试。")
        this.#active.add(id)
        const signal = AbortSignal.any([request, AbortSignal.timeout(60000)])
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
        current()
        const output = await generate(targets, signal, bytes => {
            current()
            if (bytes > 128 * 1024) throw aiFailure("ai_tool_budget_exhausted")
        })
        current()
        const { next, fields } = mergeDescriptions(preferences, targets, output)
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
