import { ServiceError } from "../errors.js"
import { TABLE_EXPORT_LIMIT } from "../../shared/schemas/table-export.js"
import { canRead, fieldPolicy } from "../../shared/schemas/source-access.js"
import { physicalTable, policyTable, rowPredicate } from "./access-policy.js"
import { getLookupMatchField } from "../../shared/file-lookup.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { CompiledQuery, Datasource, QueryParameter, QueryResultMode, TableInfo } from "./contracts.js"
import type { resolveChartLink } from "./chart-link.js"
import { controlField } from "./field-capabilities.js"
import { alignedTimeSql } from "./dialects/aligned-time.js"
import { periodBoundary, zonedTimestamp } from "./dialects/sql.js"
import { comparisonValue, invalidParams } from "./filter-values.js"
import { resolveQueryContext, type QueryOptions } from "./query-context.js"
import type { QueryRelation } from "./query-relations.js"
import { comparisonParameter, containsSql, ruleSql, tableConditions } from "./table-query.js"

export { validateChartQuery } from "./query-context.js"
export { quoteIdentifier } from "./dialects/sql.js"
export { resolveQueryTable } from "./query-binding.js"
export { getQueryRelations, type QueryRelation } from "./query-relations.js"

type ResolvedQuery = ReturnType<typeof resolveQueryContext>
type Filter = WorkspaceQuery["filters"][number]

export function validateFilterOperands(filter: Filter): void {
    if (filter.value === null && filter.operator !== "eq" && filter.operator !== "ne") {
        throw new ServiceError("invalid_input", "空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    if (filter.operator === "contains" && typeof filter.value !== "string") {
        throw new ServiceError("invalid_input", "包含筛选需要文本。", "workspace_invalid_filter_operand")
    }
}

function resultOrder(
    context: ResolvedQuery,
    columnExpression: (field: string) => string,
    targetFields: ReadonlyMap<string, string>,
) {
    const { query, dialect, derived, options, dataset, access, relation, table, related } = context
    const { quote } = dialect
    const orderField = derived ? quote : columnExpression
    const sorts = options?.sorts ?? (query.orderBy ? [query.orderBy] : dataset?.order ?? [])
    const sortable = (field: string) => {
        if (!access || dataset) return true
        const origin = query.timeBucket?.as === field ? query.timeBucket.field : field
        const target = targetFields.get(origin)
        const rule = policyTable(access, target && relation ? relation.toTable : table.name)
        const policy = fieldPolicy(rule, target ?? origin)
        return canRead(rule, policy) && !policy?.mask && policy?.sort !== false
    }
    const ordered = new Set(sorts.map(({ field }) => field))
    const ordering = sorts.map(({ field, direction }) => `${orderField(field)} ${direction.toUpperCase()}`)
    if (derived) {
        // Only the group dimensions or the distinct tuple identify a result. A scalar aggregate has at most one row.
        for (const field of query.distinct ? query.fields : query.groupBy ?? []) {
            if (!ordered.has(field) && sortable(field)) ordering.push(quote(field))
        }
    } else {
        const keys = table.columns.filter((column) => column.primaryKeyPosition)
            .sort((left, right) => left.primaryKeyPosition! - right.primaryKeyPosition!)
        if (keys.length && keys.every((key) => key.nullable !== true && sortable(key.name))) {
            for (const key of keys) {
                if (!ordered.has(key.name)) ordering.push(columnExpression(key.name))
            }
        } else if (table.rowidAlias && !keys.length) {
            ordering.push((relation || related ? "s." : "") + quote(table.rowidAlias))
        } else {
            for (const field of query.fields) if (sortable(field)) ordering.push(...dialect.tieBreakers(columnExpression(field)))
        }
    }
    return ordering.length ? ` ORDER BY ${ordering.join(", ")}` : ""
}

const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }
const functions = { count: "COUNT", sum: "SUM", avg: "AVG", min: "MIN", max: "MAX" }

function queryExpressions({ query, dialect, relation, related, chart, alignment, inputTable, engine }: ResolvedQuery) {
    const { quote } = dialect
    const targetFields = new Map(query.lookup?.fields.map(({ field, as }) => [as, field]))
    const columnExpression = (name: string): string => {
        if (!relation && !related) return quote(name)
        const targetField = targetFields.get(name)
        return targetField !== undefined ? `t.${quote(targetField)}` : `s.${quote(name)}`
    }
    const expressions = new Map<string, string>()
    const selectParams: QueryParameter[] = []
    let align: ReturnType<typeof alignedTimeSql> | undefined
    if (query.timeBucket) {
        const { as, field, unit } = query.timeBucket
        if (alignment?.length) {
            const { type } = inputTable.columns.find(column => column.name === field)!
            align = alignedTimeSql(engine, columnExpression(field), type, alignment)
            expressions.set(as, align.select(value => dialect.parameter(selectParams.push(value))))
        } else expressions.set(as, dialect.timeBucket(columnExpression(field), chart?.unit ?? unit ?? "day"))
    }
    for (const { field, fn, as } of query.aggregates ?? []) {
        if (fn === "countRows") {
            expressions.set(as, "COUNT(*)")
            continue
        }
        const column = columnExpression(field)
        expressions.set(as, fn === "countDistinct" ? `COUNT(DISTINCT ${column})` : `${functions[fn]}(${column})`)
    }
    const expression = (field: string) => expressions.get(field) ?? columnExpression(field)
    return { columnExpression, expression, targetFields, expressions, selectParams, align }
}

function queryPredicates({ engine, dataset, dialect }: ResolvedQuery, expression: (field: string) => string, selectParams: QueryParameter[]) {
    const parameters: QueryParameter[] = dataset?.parameters ?? selectParams
    const bind = (value: QueryParameter) => {
        parameters.push(value)
        return dialect.parameter(parameters.length)
    }
    const predicate = (filter: Filter, table: TableInfo, field = expression(filter.field)) => {
        validateFilterOperands(filter)
        const { operator, value } = filter
        if (value === null) return operator === "eq" ? `${field} IS NULL` : `${field} IS NOT NULL`
        const column = table.columns.find((item) => item.name === filter.field)
        const type = column && controlField(column.type, engine)
        if (!column || !type || (operator === "contains" && type.kind !== "text")) invalidParams("筛选条件与字段类型不符。")
        if (operator === "contains") return containsSql({ dialect, bind }, field, String(value))
        const typed = comparisonValue(value, column, type, engine, operator)
        const numeric = type.kind === "integer" || type.kind === "number"
        const parameter = comparisonParameter(typed, numeric, { engine, bind })
        const target = type.kind === "datetime" ? dialect.day(field) : field
        return `${target} ${operators[operator]} ${parameter}`
    }
    return { bind, predicate, parameters }
}

// Keep joins, WHERE and HAVING in SQL order so all positional bindings line up.
function queryBody(resolved: ResolvedQuery, { expression, columnExpression, selectParams, align }: ReturnType<typeof queryExpressions>) {
    const { engine, tables, rowIdentity, dialect, query, table, access, dataset, relation, linked, related, outputTable,
        options, grouped } = resolved
    const { quote, qualifier } = dialect
    const { bind, predicate, parameters } = queryPredicates(resolved, expression, selectParams)
    const physical = (name: string) => physicalTable(engine, qualifier, tables.find(t => t.name === name)!, access)
    let from = dataset ? `(${dataset.sql}) AS result_set` : physical(table.name)
    if (relation) {
        // Put the primary key first so SQLite uses its collation for a text comparison.
        const on = relation.mappings.map(({ from, to }) => `t.${quote(to!)} = s.${quote(from)}`).join(" AND ")
        const row = rowPredicate(access, tables.find(t => t.name === relation.toTable)!, engine, bind, "t.")
        from += ` AS s LEFT JOIN ${physical(relation.toTable)} AS t ON ${on}` + (row ? " AND " + row : "")
    }
    function condition(filter: Filter, field?: string, input: TableInfo = resolved.inputTable) {
        const bound = resolved.bounds.get(filter)
        if (bound) {
            const column = field ?? columnExpression(filter.field)
            const base = periodBoundary(engine, bound, column, filter.operator === "gte" ? ">=" : "<", bind)
            if (!bound.gap) return base
            const left = periodBoundary(engine, { ...bound, instant: new Date(bound.gap.start) }, column, "<", bind)
            const right = periodBoundary(engine, { ...bound, instant: new Date(bound.gap.end) }, column, ">=", bind)
            return `(${base} AND (${left} OR ${right}))`
        }
        return predicate(filter, input, field)
    }
    const where = query.filters.map(filter => condition(filter))
    if (align) where.push(...align.exclusions(bind))
    if (!dataset) {
        const row = rowPredicate(access, table, engine, bind, relation || related ? "s." : "")
        if (row) where.push(row)
    }
    function appendSelection(selection: ReturnType<typeof resolveChartLink>, conditions: string[], field: (name: string) => string) {
        const { filters, column, range, value } = selection
        for (const filter of filters) {
            conditions.push(condition(filter, field(filter.field)))
        }
        if (range) {
            const bucket = dialect.timeBucket(field(column.name), range.clock ? "second" : "day")
            conditions.push(`${bucket} >= ${bind(range.from)} AND ${bucket} ${range.final ? "<=" : "<"} ${bind(range.until)}`)
        } else {
            conditions.push(ruleSql({ field: column.name, operator: "eq", exact: true, values: [value] }, column,
                { dialect, bind, engine, expression: field }))
        }
    }
    if (linked) appendSelection(linked, where, columnExpression)
    if (rowIdentity) where.push(`${columnExpression(rowIdentity.field)} = ${bind(rowIdentity.value)}`)
    if (related) {
        from += " AS s"
        const { keyField, childField, parentTable } = related.relation
        const parent = tables.find(t => t.name === parentTable)!
        const key = `p.${quote(keyField)}`
        const conditions = [
            `${key} = s.${quote(childField)}`,
            `${key} = ${bind(related.key)}`,
            ...related.filters.map((filter) => condition(filter, `p.${quote(filter.field)}`, parent)),
        ]
        const row = rowPredicate(access, parent, engine, bind, "p.")
        if (row) conditions.push(row)
        where.push(`EXISTS (SELECT 1 FROM ${physical(parentTable)} AS p WHERE ${conditions.join(" AND ")})`)
    }
    // Grouped results must filter projected values after aggregation. Bind in SQL order, including positional dialects.
    const context = { engine, dialect, bind, expression }
    if (options && !grouped) where.push(...tableConditions(options, outputTable, context))
    if (where.length) from += ` WHERE ${where.join(" AND ")}`
    // A lookup table can have an unprojected column named like this alias.
    // Group by the validated output position, without rebinding the CASE.
    if (query.groupBy?.length) from += " GROUP BY " + query.groupBy.map(name =>
        align && query.timeBucket?.as === name ? query.fields.indexOf(name) + 1 : expression(name)).join(", ")
    const having = query.having?.map((filter) => predicate(filter, outputTable)) ?? []
    if (options && grouped) having.push(...tableConditions(options, outputTable, context))
    if (having.length) from += ` HAVING ${having.join(" AND ")}`
    return { from, parameters }
}

// Only adjust the session when converting an instant into a calendar label.
// Never change the execution environment of a saved SQL statement.
function needsCalendarZone({ engine, inputTable, outputTable, query, linked, options, related, tables, bounds }: ResolvedQuery) {
    if (query.sql || engine !== "mysql" && engine !== "postgresql") return false
    const zoned = (table: TableInfo, name: string) => table.columns.some(c => c.name === name && zonedTimestamp(engine, c.type))
    const dayFilter = (table: TableInfo, filters: Filter[]) =>
        filters.some(filter => filter.value !== null && !bounds.has(filter) && zoned(table, filter.field))
    return query.timeBucket && zoned(inputTable, query.timeBucket.field) ||
        linked?.range && zonedTimestamp(engine, linked.column.type) ||
        dayFilter(inputTable, query.filters) || query.having && dayFilter(outputTable, query.having) ||
        linked && dayFilter(inputTable, linked.filters) ||
        related && dayFilter(tables.find(table => table.name === related.relation.parentTable)!, related.filters) ||
        options?.where?.groups.some(group => group.rules.some(rule => !rule.exact && zoned(outputTable, rule.field)))
}

/** Only schema-derived identifiers and whitelisted expressions reach SQL.
 * Each database evaluates WHERE before grouping and HAVING before result pagination. */
export function compileQuery(
    source: Datasource,
    input: WorkspaceQuery,
    tables: readonly TableInfo[],
    resultMode: QueryResultMode = "rows",
    relations: readonly QueryRelation[] = [],
    params: QueryOptions = {},
): CompiledQuery {
    const resolved = resolveQueryContext(source, input, tables, resultMode, relations, params)
    const { query, dialect, relation, masks, linked, derived, options, exportFields } = resolved
    const { pageInfo = false } = params
    const { quote, selectHint } = dialect
    const fields = queryExpressions(resolved)
    const { from, parameters } = queryBody(resolved, fields)
    const { columnExpression, expression, targetFields, expressions } = fields

    // Keep the complete DISTINCT tuple and grouped aliases for cardinality and ordering.
    const outputs = exportFields && !derived ? query.fields.filter(field => exportFields.includes(field)) : query.fields
    // MySQL groups by session calendar. Keep the source wall time in the matching detail
    // column so the driver cannot convert an early morning registration to the previous UTC day.
    const selected = outputs.map((field) => {
        const value = expression(field)
        if (!derived && source.engine === "mysql" && linked?.range && linked.column.name === field &&
            /^(datetime|timestamp)\b/i.test(linked.column.type)) {
            return `CAST(${value} AS CHAR) AS ${quote(field)}`
        }
        return targetFields.has(field) || expressions.has(field) ? `${value} AS ${quote(field)}` : value
    })
    if (relation && !derived && resultMode === "rows" && !exportFields) {
        const key = relation.mappings[0]!.to!
        selected.push(`CASE WHEN t.${quote(key)} IS NOT NULL THEN 1 ELSE 0 END AS ${quote(getLookupMatchField(query.fields))}`)
    }
    const projection = `${query.distinct ? "DISTINCT " : ""}${selected.join(", ")} FROM ${from}`
    let compiled: CompiledQuery
    if (resultMode === "count" || resultMode === "tableTotal") {
        // Retain the table projection for the same column grants and result cardinality, before ordering or paging.
        const data = derived || resultMode === "tableTotal" ? `(SELECT ${projection}) AS result_rows` : from
        compiled = { sql: `SELECT${selectHint} COUNT(*) AS ${quote("count")} FROM ${data}`, parameters }
    } else {
        const order = resultOrder(resolved, columnExpression, targetFields)
        const page = exportFields ? `LIMIT ${TABLE_EXPORT_LIMIT + 1} OFFSET 0`
            : `LIMIT ${(options?.pageSize ?? query.limit) + Number(pageInfo)} OFFSET ${query.offset}`
        compiled = { sql: `SELECT${selectHint} ${projection}${order} ${page}`, parameters, ...(masks?.size && { masks }) }
        if (exportFields) compiled.resultBudget = "tableExport"
    }
    if (needsCalendarZone(resolved)) compiled.calendarZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    // Never signal template availability for a statement that failed to compile.
    params.inspect?.(resolved.visible)
    return compiled
}
