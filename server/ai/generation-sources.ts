import { buildAiMetadata } from "../datasources/ai-metadata.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import { getWorkspacePrimaryKey, type WorkspaceBindingSource } from "../workspaces/runtime-validation.js"
import { aiFailure, waitForGeneration } from "./failure.js"
import type { WorkspaceToolDataset } from "./tools/types.js"

export type GenerationSources = Pick<DatasourceService, "getPublic" | "describe" | "isScopeCurrent">

type GenerationSource = Omit<WorkspaceBindingSource, "relations"> & {
    id: string
    name: string
    metadataRevision: number
    fileRevision?: number
    relations: ReturnType<typeof buildAiMetadata>["relations"]
    warnings: readonly string[]
}

export async function prepareSources(sources: GenerationSources, selectedIds: ReadonlySet<string>, signal: AbortSignal) {
    const metadata = new Map<string, GenerationSource>()
    for (const id of selectedIds) {
        signal.throwIfAborted()
        const source = sources.getPublic(id)
        if (!source) throw new ServiceError("invalid_input", "所选数据源不存在，请重新选择。")
        let schema
        try {
            schema = await waitForGeneration(() => sources.describe(id, signal), signal)
        } catch (error) {
            if (signal.aborted || error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "无法读取所选数据源的结构，请检查连接后重试。")
        }
        if (schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")) {
            throw new ServiceError("invalid_input", "数据源结构过多，读取不完整，暂时无法安全生成工作台。")
        }
        const context = buildAiMetadata(schema, schema.preferences, source.engine === "file")
        if (!context.tables.length) throw new ServiceError("invalid_input", "数据源没有可供 AI 使用的表和字段，请在数据源结构中调整范围。")
        const { tables } = context
        metadata.set(id, {
            id,
            name: source.name,
            engine: source.engine,
            metadataRevision: schema.preferences.revision,
            fileRevision: schema.fileRevision,
            tables,
            relations: context.relations,
            // The authorized projection retains complete keys only.
            primaryKeyTables: tables,
            warnings: schema.warnings
                .map(({ code }) => code)
                .filter((code) => code === "details_unavailable" || code === "keys_unavailable" || code === "keys_truncated"),
        })
    }
    return new GenerationScope(metadata, sources)
}

class GenerationScope {
    readonly bindings: ReadonlyMap<string, GenerationSource>
    readonly #sources: GenerationSources

    constructor(bindings: ReadonlyMap<string, GenerationSource>, sources: GenerationSources) {
        this.bindings = bindings
        this.#sources = sources
    }

    assertScopeCurrent(): void {
        for (const { id, metadataRevision, fileRevision } of this.bindings.values()) {
            if (!this.#sources.isScopeCurrent(id, metadataRevision, fileRevision)) throw aiFailure("ai_source_scope_changed")
        }
    }

    getDataset(id: string, table: string) {
        return makeDataset(this.bindings.get(id), table)
    }

    toolSources() {
        return Array.from(this.bindings.values(), ({ id, tables }) => ({
            id,
            tables: tables.map(({ name, kind, description }) => ({ name, kind, description })),
        }))
    }

    promptSources(summaryOnly: boolean) {
        return Array.from(this.bindings.values(), ({ id, name, engine, tables, relations }) =>
            summaryOnly ? { id, name, engine } : { id, name, engine, tables, relations })
    }

    targetSource(id: string, table: string, lookup?: { relationId: string; fields: readonly { field: string; as: string }[] }) {
        const source = this.bindings.get(id)!
        const relation = lookup && source.relations.find((item) => item.id === lookup.relationId && item.fromTable === table)
        const target = relation && source.tables.find((item) => item.name === relation.toTable)
        const fields = new Set(lookup?.fields.map((item) => item.field))
        return {
            id,
            tables: source.tables.filter((item) => item.name === table),
            ...(target && relation && { lookupTarget: {
                name: target.name,
                relationId: relation.id,
                mappings: relation.mappings,
                columns: target.columns.filter((column) => fields.has(column.name)),
            } }),
        }
    }
}

function makeDataset(source: GenerationSource | undefined, tableName: string): WorkspaceToolDataset | undefined {
    const table = source?.tables.find((item) => item.name === tableName)
    if (!source || !table) return undefined

    const primaryKey = table.columns
        .filter((column) => column.primaryKeyPosition)
        .sort((left, right) => (left.primaryKeyPosition ?? 0) - (right.primaryKeyPosition ?? 0))
        .map(({ name }) => name)
    const rowKey = getWorkspacePrimaryKey(table)
    const rowKeyType = rowKey && datasourceFieldType(rowKey.type, source.engine)
    return {
        ...table,
        engine: source.engine,
        primaryKey: primaryKey.length ? primaryKey : undefined,
        rowKeyField: rowKey && (rowKeyType === "integer" || rowKeyType === "text") ? rowKey.name : undefined,
        relations: source.relations.filter((relation) => relation.fromTable === tableName || relation.toTable === tableName),
        warnings: source.warnings,
    }
}
