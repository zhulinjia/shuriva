import { subviewOf } from "../../shared/workspace-subviews.js"
import { hasAccessPolicy } from "../../shared/schemas/source-access.js"
import { validationAccess } from "../datasources/access-policy.js"
import { metricBinding } from "../datasources/business-metric.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { bindingTables, buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import { getQueryRelations } from "../datasources/query.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceBindingSource } from "./runtime-validation.js"

export type WorkspaceSources = Pick<DatasourceService, "getPublic" | "describe" | "execute"> & Partial<Pick<DatasourceService, "isScopeCurrent" | "policy">>

export async function readBindingSource(sources: WorkspaceSources, id: string, signal?: AbortSignal) {
    const source = sources.getPublic(id)
    if (!source || source.id !== id) throw new ServiceError("invalid_input", "工作台的数据源不存在。")
    const schema = await sources.describe(id, signal)
    return { engine: source.engine, prepared: { id, schema } }
}

export type ReadSource = Awaited<ReturnType<typeof readBindingSource>>

export function linkedChart(document: WorkspaceDocument, componentId: string) {
    const component = document.components.find(item => item.id === componentId)
    if (component?.type !== "chart") return false
    return document.components.some(item => subviewOf(item)?.ownerId === componentId)
}

export function bindingMetadata(source: ReadSource, scoped: boolean, requireComplete = scoped): WorkspaceBindingSource {
    const { id, schema } = source.prepared
    const partial = schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")
    if (requireComplete && partial) {
        throw new ServiceError("invalid_input", "数据源结构不完整，请在读取完整结构后重试。", "workspace_source_unavailable")
    }
    // A saved binding belongs to the administrator. New draft bindings must still be
    // available to the assistant at preview, on every page, and at save time.
    const restricted = scoped && (schema.preferences.aiScope.mode === "selected" ||
        schema.preferences.aiScope.excludedTables?.length || schema.preferences.aiScope.excluded?.length || hasAccessPolicy(schema.preferences.access))
        ? buildAiMetadata(schema, schema.preferences, source.engine, id)
        : undefined
    const tables = restricted ? bindingTables(schema.tables, restricted.tables) : schema.tables
    const relations = restricted?.relations ?? getQueryRelations(schema.tables, schema.preferences.relations, source.engine, id)
    const reservedLookupNames = restricted && new Map(schema.tables.map((table) => [
        table.name, new Set(table.columns.map(({ name }) => name.toLowerCase())),
    ]))
    return {
        engine: source.engine,
        validateMetric: metricBinding(schema, schema.preferences, source.engine),
        access: validationAccess(schema.preferences.access, schema.tables, source.engine),
        tables,
        primaryKeyTables: partial ? [] : restricted ? completeKeyTables(schema.tables, tables) : schema.tables,
        relations,
        warnings: schema.warnings.map(({ code }) => code),
        reservedLookupNames,
    }
}
