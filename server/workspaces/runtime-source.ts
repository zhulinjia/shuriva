import { subviewOf } from "../../shared/workspace-subviews.js"
import { effectiveAccess, validationAccess } from "../datasources/access-policy.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { bindingTables, buildAiMetadata, completeKeyTables } from "../datasources/ai-metadata.js"
import { getQueryRelations } from "../datasources/query.js"
import type { DatasourceService } from "../datasources/service.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceBindingSource } from "./runtime-validation.js"

export type WorkspaceSources = Pick<DatasourceService, "getPublic" | "describe" | "execute"> & Partial<Pick<DatasourceService, "isScopeCurrent" | "policy" | "prepareRead">>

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
    const restricted = scoped
        ? buildAiMetadata(schema, schema.preferences, source.engine, id)
        : undefined
    const tables = restricted ? bindingTables(schema.tables, restricted.tables) : schema.tables
    const relations = restricted?.relations ?? getQueryRelations(schema.tables, schema.preferences.relations, source.engine, id)
    return {
        engine: source.engine,
        access: (scoped ? validationAccess : effectiveAccess)(schema.preferences.access, schema.tables),
        tables,
        primaryKeyTables: partial ? [] : restricted ? completeKeyTables(schema.tables, tables) : schema.tables,
        relations,
        warnings: schema.warnings.map(({ code }) => code),
    }
}
