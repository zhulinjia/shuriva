import { ServiceError } from "../errors.js"
import { getLookupMatchField } from "../../shared/file-lookup.js"
import { querySchema, WORKSPACE_QUERY_FILTER_LIMIT, workspaceRowKeySchema } from "../../shared/schemas/workspace.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import type { CompiledQuery, Datasource, ParentConstraint, QueryParameter, QueryResultMode, RowIdentity, TableInfo } from "./contracts.js"
import { sqlDialect } from "./dialects/sql.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { invalidParams, parseFilterValue } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"
import type { QueryRelation } from "./query-relations.js"
import { resolveParentConstraint } from "./related-rows.js"
import { containsSql, tableConditions, validateTableQuery } from "./table-query.js"
import { tableSummarySql } from "./table-summary.js"

export { quoteIdentifier } from "./dialects/sql.js"
export { resolveQueryTable } from "./query-binding.js"
export { getQueryRelations, type QueryRelation } from "./query-relations.js"

type Filter = WorkspaceQuery["filters"][number]

export function validateFilterOperands(filter: Filter): void {
    if (filter.value === null && filter.operator !== "eq" && filter.operator !== "ne") {
        throw new ServiceError("invalid_input", "空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    if (filter.operator === "contains" && typeof filter.value !== "string") {
        throw new ServiceError("invalid_input", "包含筛选需要文本。", "workspace_invalid_filter_operand")
    }
}

const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }
const functions = { count: "COUNT", sum: "SUM", avg: "AVG", min: "MIN", max: "MAX" }

/** Only schema-derived identifiers and whitelisted expressions reach SQL.
 * Each database evaluates WHERE before grouping and HAVING before result pagination. */
export function compileQuery(
    source: Datasource,
    input: WorkspaceQuery,
    tables: readonly TableInfo[],
    resultMode: QueryResultMode = "rows",
    relations: readonly QueryRelation[] = [],
    {
        pageInfo = false, rowIdentity, parent, table: tableParams,
    }: { pageInfo?: boolean; rowIdentity?: RowIdentity; parent?: ParentConstraint; table?: TableQueryParams } = {},
): CompiledQuery {
    const parsed = querySchema.safeParse(input)
    if (!parsed.success) invalidParams("查询格式或分页参数无效。")
    const query = parsed.data
    if (query.datasourceId !== source.id) throw new ServiceError("invalid_input", "查询与数据源绑定不符。", "workspace_datasource_mismatch")
    if (resultMode !== "rows" && resultMode !== "count") invalidParams("查询结果类型无效。")
    if (tableParams !== undefined && (rowIdentity || resultMode !== "rows")) invalidParams("表格查询选项只能用于记录列表。")
    const options = tableParams === undefined ? undefined : validateTableQuery(tableParams, query)
    const { table, inputTable, outputTable, relation, grouped } = resolveQueryTable(query, tables, source.engine, relations)
    const derived = grouped || query.distinct
    if (parent !== undefined && (rowIdentity || resultMode !== "rows")) invalidParams("关联列表不能用于行详情或计数。")
    const related = parent === undefined ? undefined : resolveParentConstraint(source, query, tables, relations, parent)
    if (rowIdentity) {
        const keys = inputTable.columns.filter((column) => column.primaryKeyPosition)
        if (derived || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT || !workspaceRowKeySchema.safeParse(rowIdentity.value).success ||
            keys.length !== 1 || keys[0]?.name !== rowIdentity.field || keys[0].primaryKeyPosition !== 1 || keys[0].nullable === true) {
            invalidParams("行详情的主键条件无效。")
        }
    }

    const dialect = sqlDialect(source)
    const { quote, selectHint, qualifier } = dialect
    const targetFields = new Map(query.lookup?.fields.map(({ field, as }) => [as, field]))
    const columnExpression = (name: string): string => {
        if (!relation && !related) return quote(name)
        const targetField = targetFields.get(name)
        return targetField !== undefined ? `t.${quote(targetField)}` : `s.${quote(name)}`
    }
    const expressions = new Map<string, string>()
    if (query.timeBucket) expressions.set(query.timeBucket.as, dialect.day(columnExpression(query.timeBucket.field)))
    for (const { field, fn, as } of query.aggregates ?? []) {
        expressions.set(as, `${functions[fn]}(${columnExpression(field)})`)
    }
    const expression = (field: string) => expressions.get(field) ?? columnExpression(field)
    const parameters: QueryParameter[] = []
    const bind = (value: QueryParameter) => {
        parameters.push(value)
        return dialect.parameter(parameters.length)
    }
    const predicate = (filter: Filter, aggregate: boolean, field = expression(filter.field)) => {
        validateFilterOperands(filter)
        const { operator, value } = filter
        if (value === null) return operator === "eq" ? `${field} IS NULL` : `${field} IS NOT NULL`
        const column = aggregate && outputTable.columns.find((item) => item.name === filter.field)
        const type = column && datasourceFieldType(column.type, source.engine)
        if (aggregate && (!type || (operator === "contains" && type !== "text"))) invalidParams("聚合条件与字段类型不符。")
        if (operator === "contains") return containsSql({ dialect, bind }, field, String(value))
        const typed = type && !(type === "text" && value === "") ? parseFilterValue(value, type, source.engine) : value
        const parameter = bind(typed)
        // SQLite aggregates have no affinity, so exact numeric text must be converted on the parameter side.
        const cast = (source.engine === "sqlite" || source.engine === "file") && typeof typed === "string" &&
            (type === "integer" || type === "number")
        return `${field} ${operators[operator]} ${cast ? `CAST(${parameter} AS NUMERIC)` : parameter}`
    }

    let from = qualifier + quote(table.name)
    if (relation) {
        // Put the primary key first so SQLite uses its collation for a text comparison.
        const on = relation.mappings.map(({ from, to }) => `t.${quote(to!)} = s.${quote(from)}`).join(" AND ")
        from += ` AS s LEFT JOIN ${qualifier}${quote(relation.toTable)} AS t ON ${on}`
    }
    const where = query.filters.map((filter) => predicate(filter, false))
    if (rowIdentity) where.push(`${columnExpression(rowIdentity.field)} = ${bind(rowIdentity.value)}`)
    if (related) {
        from += " AS s"
        const { keyField, childField, parentTable } = related.relation
        const key = `p.${quote(keyField)}`
        const conditions = [
            `${key} = s.${quote(childField)}`,
            `${key} = ${bind(related.key)}`,
            ...related.filters.map((filter) => predicate(filter, false, `p.${quote(filter.field)}`)),
        ]
        where.push(`EXISTS (SELECT 1 FROM ${qualifier}${quote(parentTable)} AS p WHERE ${conditions.join(" AND ")})`)
    }
    // Grouped results must filter projected values after aggregation. Bind in SQL order, including positional dialects.
    const context = { engine: source.engine, dialect, bind, expression }
    if (options && !grouped) where.push(...tableConditions(options, outputTable, context))
    if (where.length) from += ` WHERE ${where.join(" AND ")}`
    if (query.groupBy?.length) from += ` GROUP BY ${query.groupBy.map(expression).join(", ")}`
    const having = query.having?.map((filter) => predicate(filter, true)) ?? []
    if (options && grouped) having.push(...tableConditions(options, outputTable, context))
    if (having.length) from += ` HAVING ${having.join(" AND ")}`

    const selected = query.fields.map((field) => targetFields.has(field) || expressions.has(field)
        ? `${expression(field)} AS ${quote(field)}` : expression(field))
    if (relation && !derived && resultMode !== "count" && !options?.summary) {
        const key = relation.mappings[0]!.to!
        selected.push(`CASE WHEN t.${quote(key)} IS NOT NULL THEN 1 ELSE 0 END AS ${quote(getLookupMatchField(query.fields))}`)
    }
    const projection = `${query.distinct ? "DISTINCT " : ""}${selected.join(", ")} FROM ${from}`
    if (options?.summary) {
        return { sql: tableSummarySql(options.summary, projection, outputTable, source.engine, dialect, pageInfo), parameters }
    }
    if (resultMode === "count") {
        const data = derived ? `(SELECT ${projection}) AS result_rows` : from
        return { sql: `SELECT${selectHint} COUNT(*) AS ${quote("count")} FROM ${data}`, parameters }
    }

    const orderField = derived ? quote : columnExpression
    const sorts = options?.sorts ?? (query.orderBy ? [query.orderBy] : [])
    const ordered = new Set(sorts.map(({ field }) => field))
    const ordering = sorts.map(({ field, direction }) => `${orderField(field)} ${direction.toUpperCase()}`)
    if (derived) {
        // Only the group dimensions or the distinct tuple identify a result. A scalar aggregate has at most one row.
        for (const field of query.distinct ? query.fields : query.groupBy ?? []) {
            if (!ordered.has(field)) ordering.push(quote(field))
        }
    } else {
        const keys = table.columns.filter((column) => column.primaryKeyPosition)
            .sort((left, right) => left.primaryKeyPosition! - right.primaryKeyPosition!)
        if (keys.length && keys.every((key) => key.nullable !== true)) {
            for (const key of keys) {
                if (!ordered.has(key.name)) ordering.push(columnExpression(key.name))
            }
        } else if (table.rowidAlias) {
            ordering.push((relation || related ? "s." : "") + quote(table.rowidAlias))
        } else {
            for (const field of query.fields) ordering.push(...dialect.tieBreakers(columnExpression(field)))
        }
    }
    const order = ordering.length ? ` ORDER BY ${ordering.join(", ")}` : ""
    const page = `LIMIT ${(options?.pageSize ?? query.limit) + Number(pageInfo)} OFFSET ${query.offset}`
    return { sql: `SELECT${selectHint} ${projection}${order} ${page}`, parameters }
}
