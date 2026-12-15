import { createHash } from "node:crypto"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceColumn, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { isPlainRowsQuery, isSelectableParentKey, querySchema, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import type { Datasource, ParentConstraint } from "./contracts.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { invalidParams } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"
import { foreignKeyId, supportsLookup, type QueryRelation } from "./query-relations.js"

type RowsRelation = {
    parentTable: string
    childTable: string
    keyField: string
    childField: string
    keyType: "text" | "integer"
    mappingFingerprint: string
}

function keyKind(column: DatasourceColumn, engine: DatasourceEngine) {
    const type = datasourceFieldType(column.type, engine)
    if (type === "text") return type
    // BIGINT may come back as a decimal string. Never coerce it through a JS number.
    if (type === "integer" && !/^(?:bigint|int8|unsigned big int)\b/i.test(column.type.trim())) return type
}

function columnSignature(column: DatasourceColumn) {
    return [column.name, column.type, column.nullable, column.primaryKeyPosition]
}

/** Use the complete table metadata and only relations available in the caller's current scope. */
export function resolveRowsRelation(
    sourceId: string,
    engine: DatasourceEngine,
    tables: readonly DatasourceTable[],
    relations: readonly QueryRelation[],
    relationId: string,
): RowsRelation | undefined {
    if (!relationId || engine === "file") return
    const candidates = relations.filter(({ id }) => id === relationId)
    const relation = candidates[0]
    if (candidates.length !== 1 || !relation || relation.fromTable === relation.toTable || relation.mappings.length !== 1) return
    if (relation.source !== "user" && (relation.source !== "database" || foreignKeyId(sourceId, relation) !== relationId)) return
    const child = tables.find(({ name }) => name === relation.fromTable)
    const parent = tables.find(({ name }) => name === relation.toTable)
    if (child?.kind !== "table" || parent?.kind !== "table" || !supportsLookup(child, parent, relation, engine)) return
    const childKeys = child.columns.filter((column) => column.primaryKeyPosition)
    if (childKeys.length > 1 || (childKeys.length && childKeys[0]!.primaryKeyPosition !== 1)) return
    const { from, to } = relation.mappings[0]!
    const foreignKey = child.columns.find(({ name }) => name === from)
    const key = parent.columns.find(({ name }) => name === to)
    if (!foreignKey || !key || key.nullable !== false || key.primaryKeyPosition !== 1) return
    const keyType = keyKind(key, engine)
    if (!keyType || keyType !== keyKind(foreignKey, engine)) return

    // Descriptions may change freely. A saved relation ID alone cannot identify its mapping.
    const signature = JSON.stringify([
        sourceId, engine, relation.source, relationId,
        child.name, columnSignature(foreignKey), childKeys.map(columnSignature),
        parent.name, columnSignature(key),
    ])
    return {
        parentTable: parent.name, childTable: child.name, keyField: key.name, childField: foreignKey.name, keyType,
        mappingFingerprint: createHash("sha256").update(signature).digest("base64url"),
    }
}

export function normalizeParentKey(value: string | number, type: RowsRelation["keyType"]): string | number {
    if (isSelectableParentKey(value) && typeof value === (type === "integer" ? "number" : "string")) return value
    invalidParams("所选行的主键与父表字段类型不符或超出可用范围。")
}

export function resolveParentConstraint(
    source: Datasource,
    child: WorkspaceQuery,
    tables: readonly DatasourceTable[],
    relations: readonly QueryRelation[],
    parent: ParentConstraint,
) {
    const parsed = querySchema.safeParse(parent?.query)
    if (!parsed.success || !isPlainRowsQuery(parsed.data) || !isPlainRowsQuery(child)) invalidParams("关联列表仅支持原始表格查询。")
    const query = parsed.data
    const relation = resolveRowsRelation(source.id, source.engine, tables, relations, parent.relationId)
    if (!relation || relation.mappingFingerprint !== parent.mappingFingerprint || query.datasourceId !== source.id ||
        relation.childTable !== child.table || relation.parentTable !== query.table || !query.fields.includes(relation.keyField)) {
        throw new ServiceError("invalid_input", "关联列表的映射不可用，请检查并重新绑定。", "workspace_relation_unavailable")
    }
    resolveQueryTable(query, tables, source.engine)
    return { relation, filters: query.filters, key: normalizeParentKey(parent.key, relation.keyType) }
}
