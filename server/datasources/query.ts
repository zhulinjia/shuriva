import { ServiceError } from "../errors.js"
import { getLookupMatchField } from "../../shared/file-lookup.js"
import { querySchema, WORKSPACE_QUERY_FILTER_LIMIT, workspaceRowKeySchema } from "../../shared/schemas/workspace.js"
import type { DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { CompiledQuery, Datasource, QueryParameter, QueryResultMode, RowIdentity, TableInfo } from "./contracts.js"

export function quoteIdentifier(value: string, engine: DatasourceEngine): string {
  const delimiter = engine === "mysql" ? "`" : '"'
  return delimiter + value.replaceAll(delimiter, delimiter + delimiter) + delimiter
}

export function validateFilterOperands(filter: WorkspaceQuery["filters"][number]): void {
    if (filter.value === null && filter.operator !== "eq" && filter.operator !== "ne") {
        throw new ServiceError("invalid_input", "空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    if (filter.operator === "contains" && typeof filter.value !== "string") {
        throw new ServiceError("invalid_input", "包含筛选需要文本。", "workspace_invalid_filter_operand")
    }
}

/**
 * Only schema-derived identifiers and the supported query grammar reach SQL.
 * Values use driver parameters; numeric limits are revalidated here so this
 * boundary remains safe when called outside an HTTP route.
 */
export function compileQuery(
  source: Datasource,
  input: WorkspaceQuery,
  tables: readonly TableInfo[],
  resultMode: QueryResultMode = "rows",
  relations: readonly FileLookupRelation[] = [],
  { pageInfo = false, rowIdentity }: { pageInfo?: boolean; rowIdentity?: RowIdentity } = {},
): CompiledQuery {
  const query = querySchema.parse(input)
  if (query.datasourceId !== source.id) throw new ServiceError("invalid_input", "查询与数据源绑定不符。", "workspace_datasource_mismatch")
  const { table, relation } = resolveQueryTable(query, tables, source.engine, relations)
  if (rowIdentity && (query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT || !workspaceRowKeySchema.safeParse(rowIdentity.value).success ||
      !table.columns.some((column) => column.name === rowIdentity.field && column.primaryKeyPosition === 1))) {
    throw new ServiceError("invalid_input", "行详情的主键条件无效。", "workspace_invalid_params")
  }
  const targetFields = new Map(query.lookup?.fields.map(({ field, as }) => [as, field]))
  const columnExpression = (name: string): string => {
    if (!relation) return quoteIdentifier(name, source.engine)
    const targetField = targetFields.get(name)
    return targetField !== undefined
      ? `t.${quoteIdentifier(targetField, source.engine)}`
      : `s.${quoteIdentifier(name, source.engine)}`
  }

  const parameters: QueryParameter[] = []
  const addParameter = (value: QueryParameter): string => {
    parameters.push(value)
    return source.engine === "postgresql" ? `$${parameters.length}` : "?"
  }
  const where = query.filters.map((filter) => {
    validateFilterOperands(filter)
    const field = columnExpression(filter.field)
    if (filter.value === null) {
      return filter.operator === "eq" ? `${field} IS NULL` : `${field} IS NOT NULL`
    }
    if (filter.operator === "contains") {
      const value = String(filter.value).replace(/[!%_]/g, "!$&")
      const textField = source.engine === "mysql" ? `CAST(${field} AS CHAR)` : `CAST(${field} AS TEXT)`
      return `${textField} LIKE ${addParameter(`%${value}%`)} ESCAPE '!'`
    }
    const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }
    return `${field} ${operators[filter.operator]} ${addParameter(filter.value)}`
  })

  if (rowIdentity) where.push(`${columnExpression(rowIdentity.field)} = ${addParameter(rowIdentity.value)}`)
  const tableName = source.engine === "postgresql"
    ? `${quoteIdentifier(source.config.schema, source.engine)}.${quoteIdentifier(table.name, source.engine)}`
    : quoteIdentifier(table.name, source.engine)
  const from = relation
    ? `${tableName} AS s LEFT JOIN ${quoteIdentifier(relation.toTable, source.engine)} AS t ON ${relation.mappings
        .map(({ from, to }) => `s.${quoteIdentifier(from, source.engine)} = t.${quoteIdentifier(to!, source.engine)}`)
        .join(" AND ")}`
    : tableName
  const hint = source.engine === "mysql" ? " /*+ MAX_EXECUTION_TIME(5000) */" : ""
  const conditions = where.length ? ` WHERE ${where.join(" AND ")}` : ""
  if (resultMode === "count") {
    return { sql: `SELECT${hint} COUNT(*) AS ${quoteIdentifier("count", source.engine)} FROM ${from}${conditions}`, parameters }
  }
  const selected = query.fields.map((field) => targetFields.has(field)
    ? `${columnExpression(field)} AS ${quoteIdentifier(field, source.engine)}`
    : columnExpression(field))
  if (relation) {
    const key = relation.mappings[0]!.to!
    selected.push(`t.${quoteIdentifier(key, source.engine)} IS NOT NULL AS ${quoteIdentifier(getLookupMatchField(query.fields), source.engine)}`)
  }
  const ordering = query.orderBy ? [`${columnExpression(query.orderBy.field)} ${query.orderBy.direction.toUpperCase()}`] : []
  const keys = table.columns.filter((column) => column.primaryKeyPosition)
                              .sort((left, right) => left.primaryKeyPosition! - right.primaryKeyPosition!)
  const stableKeys = keys.every(key => key.nullable !== true) ? keys : []
  for (const key of stableKeys) {
    if (query.orderBy?.field !== key.name) ordering.push(columnExpression(key.name))
  }
  // The SQLite adapter verifies whether a rowid exists and which alias is visible.
  if (!stableKeys.length) {
    const rowid = table.rowidAlias
    if (rowid) ordering.push((relation ? "s." : "") + quoteIdentifier(rowid, source.engine))
    else for (const field of query.fields) {
      const expression = columnExpression(field)
      // Ungrouped views have no row identity. Stabilize the visible values, including collation ties.
      if (source.engine === "postgresql") ordering.push(`CAST(${expression} AS TEXT) COLLATE "C"`)
      else if (source.engine === "mysql") ordering.push(`CAST(${expression} AS BINARY)`)
      else ordering.push(`typeof(${expression})`, `CAST(${expression} AS BLOB)`)
    }
  }
  const order = ordering.length ? " ORDER BY " + ordering.join(", ") : ""
  const sql = `SELECT${hint} ${selected.join(", ")} FROM ${from}${conditions}${order} LIMIT ${query.limit + Number(pageInfo)} OFFSET ${query.offset}`
  return { sql, parameters }
}

type SavedRelation = DatasourcePreferences["relations"][number]
export type FileLookupRelation = Pick<SavedRelation, "fromTable" | "toTable"> & {
    id?: string
    mappings: readonly { from: string; to: string | null }[]
}

export function resolveQueryTable(query: WorkspaceQuery, tables: readonly TableInfo[], engine: DatasourceEngine, relations: readonly FileLookupRelation[] = []) {
  const base = tables.find((item) => item.name === query.table)
  if (!base) throw new ServiceError("invalid_input", "查询引用的表或字段不可用，或重复选择了字段。", "workspace_field_unavailable")
  let relation: FileLookupRelation | undefined
  let table = base
  const lookup = query.lookup
  if (lookup) {
    relation = relations.find(({ id, fromTable }) => id === lookup.relationId && fromTable === base.name)
    const target = tables.find(({ name }) => name === relation?.toTable)
    if (engine !== "file" || !relation || !target || !relation.mappings.length) {
      throw new ServiceError("invalid_input", "查询引用的文件表关系已失效，请检查数据源关系和工作台绑定。", "file_relation_unavailable")
    }
    const targetColumns = new Map(target.columns.map((column) => [column.name, column]))
    const baseNames = new Set(base.columns.map((column) => column.name))
    if (!relation.mappings.every(({ from, to }) => baseNames.has(from) && to !== null && targetColumns.has(to))) {
      throw new ServiceError("invalid_input", "查询的文件关联或字段投影不可用。", "file_relation_unavailable")
    }
    const names = new Set(base.columns.map(({ name }) => name.toLowerCase()))
    const aliases = lookup.fields.map(({ field, as }) => {
      const column = targetColumns.get(field)
      if (!column || names.has(as.toLowerCase()) || !query.fields.includes(as) || as.includes("\0")) throw new ServiceError("invalid_input", "查询的文件关联或字段投影不可用。", "file_relation_unavailable")
      names.add(as.toLowerCase())
      return { name: as, type: column.type, description: column.description, nullable: true }
    })
    table = { ...base, columns: [...base.columns, ...aliases] }
  }
  const columns = new Set(table.columns.map((column) => column.name))
  const referencedFields = [
    ...query.fields,
    ...query.filters.map((filter) => filter.field),
    ...(query.orderBy ? [query.orderBy.field] : []),
  ]
  if (referencedFields.some((field) => !columns.has(field))) throw new ServiceError("invalid_input", "查询引用的表或字段不可用，或重复选择了字段。", "workspace_field_unavailable")
  if (new Set(query.fields).size !== query.fields.length) throw new ServiceError("invalid_input", "查询引用的表或字段不可用，或重复选择了字段。", "workspace_field_unavailable")
  return { table, relation }
}
