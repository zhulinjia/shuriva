import { ServiceError } from "../errors.js"
import { canRead, fieldPolicy, type SourceAccess } from "../../shared/schemas/source-access.js"
import { allowField, guardRead, physicalTable, policyTable, rowPredicate } from "./access-policy.js"
import { getLookupMatchField } from "../../shared/file-lookup.js"
import { querySchema, WORKSPACE_QUERY_FILTER_LIMIT, workspaceRowKeySchema } from "../../shared/schemas/workspace.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { chartQueryParamsSchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import type { ChartLinkConstraint, CompiledQuery, Datasource, ParentConstraint, QueryParameter, QueryResultMode, RowIdentity, TableInfo } from "./contracts.js"
import { resolveChartLink } from "./chart-link.js"
import { sqlDialect } from "./dialects/sql.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { invalidParams, parseFilterValue } from "./filter-values.js"
import { resolveQueryTable } from "./query-binding.js"
import type { QueryRelation } from "./query-relations.js"
import { resolveParentConstraint } from "./related-rows.js"
import { containsSql, ruleSql, tableConditions, validateTableQuery } from "./table-query.js"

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

export function validateChartQuery(input: ChartQueryParams, query: WorkspaceQuery) {
    const parsed = chartQueryParamsSchema.safeParse(input)
    if (!parsed.success || !query.timeBucket) invalidParams("图表时间范围或分组无效。")
    if (parsed.data.from && query.filters.length + 2 > WORKSPACE_QUERY_FILTER_LIMIT) {
        invalidParams("固定条件和日期区间超出查询限制，请减少筛选条件。")
    }
    return parsed.data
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
        pageInfo = false, rowIdentity, parent, table: tableParams, chart: chartParams, link, access, inspect,
    }: {
        pageInfo?: boolean; rowIdentity?: RowIdentity; parent?: ParentConstraint; table?: TableQueryParams;
        chart?: ChartQueryParams; link?: ChartLinkConstraint; access?: SourceAccess
        inspect?: (visible: boolean) => void
    } = {},
): CompiledQuery {
    const parsed = querySchema.safeParse(input)
    if (!parsed.success) invalidParams("查询格式或分页参数无效。")
    const query = parsed.data
    if (query.datasourceId !== source.id) throw new ServiceError("invalid_input", "查询与数据源绑定不符。", "workspace_datasource_mismatch")
    if (resultMode !== "rows" && resultMode !== "count" && resultMode !== "tableTotal") invalidParams("查询结果类型无效。")
    if (resultMode === "tableTotal" && (rowIdentity || pageInfo)) invalidParams("表格总数不能用于行操作或读取分页记录。")
    if (tableParams !== undefined && (rowIdentity || resultMode === "count")) invalidParams("表格查询选项只能用于记录列表。")
    if (chartParams !== undefined && (resultMode !== "rows" || rowIdentity || parent || tableParams !== undefined)) {
        invalidParams("图表查询选项只能用于时间图表。")
    }
    const chart = chartParams === undefined ? undefined : validateChartQuery(chartParams, query)
    const options = tableParams === undefined ? undefined : validateTableQuery(tableParams, query)
    if (link !== undefined && parent) invalidParams("关联列表只能通过父表接收图表联动。")
    const linked = link === undefined ? undefined : resolveChartLink(link, query, source, tables, { chart, table: options, keyed: !!rowIdentity })
    if ((query.sql && (link || parent || rowIdentity)) || link?.query.sql || parent?.query.sql) invalidParams("SQL 结果不支持原表行绑定。")
    const dialect = sqlDialect(source)
    // A connection's private PostgreSQL schema is never part of the display template.
    if (inspect) dialect.qualifier = ""
    const { table, inputTable, outputTable, relation, grouped, dataset } =
        resolveQueryTable(query, tables, source.engine, relations, undefined, dialect.qualifier, access)
    const masks = access && !dataset ? guardRead(access, query, relation?.toTable, options) : undefined
    if (access && !dataset) {
        const base = policyTable(access, query.table)
        if (rowIdentity) allowField(base, rowIdentity.field, "filter")
        if (link) guardRead(access, link.query)
        if (parent) {
            guardRead(access, parent.query)
            if (parent.link) guardRead(access, parent.link.query)
        }
        if (relation) for (const key of relation.mappings) {
            allowField(base, key.from, "join")
            allowField(policyTable(access, relation.toTable), key.to!, "join")
        }
    }
    const derived = grouped || query.distinct
    if (parent !== undefined && (rowIdentity || resultMode === "count")) invalidParams("关联列表不能用于行详情或计数卡。")
    const related = parent === undefined ? undefined : resolveParentConstraint(source, query, tables, relations, parent)
    if (inspect) {
        // Resolve physical dependencies before projecting away joins, subqueries or COUNT(*) inputs.
        const dependencies = new Set(dataset?.dependencies.keys() ?? [table.name])
        if (relation) dependencies.add(relation.toTable)
        if (related) dependencies.add(related.relation.parentTable)
        if (parent) dependencies.add(parent.query.table)
        if (link) dependencies.add(link.query.table)
        if (parent?.link) dependencies.add(parent.link.query.table)
        const protectedRows = [...dependencies].some(name => policyTable(access, name)?.row)
        const aggregateOnly = query.aggregates?.some(({ field }) => {
            const lookup = query.lookup?.fields.find(item => item.as === field)
            const policy = policyTable(access, lookup && relation ? relation.toTable : table.name)
            return !canRead(policy, fieldPolicy(policy, lookup?.field ?? field))
        })
        inspect(!protectedRows && !aggregateOnly && !masks?.size)
    }
    if (rowIdentity) {
        const keys = inputTable.columns.filter((column) => column.primaryKeyPosition)
        if (derived || query.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT || !workspaceRowKeySchema.safeParse(rowIdentity.value).success ||
            keys.length !== 1 || keys[0]?.name !== rowIdentity.field || keys[0].primaryKeyPosition !== 1 || keys[0].nullable === true) {
            invalidParams("行详情的主键条件无效。")
        }
    }

    const { quote, selectHint, qualifier } = dialect
    const targetFields = new Map(query.lookup?.fields.map(({ field, as }) => [as, field]))
    const columnExpression = (name: string): string => {
        if (!relation && !related) return quote(name)
        const targetField = targetFields.get(name)
        return targetField !== undefined ? `t.${quote(targetField)}` : `s.${quote(name)}`
    }
    const expressions = new Map<string, string>()
    if (query.timeBucket) {
        const { as, field, unit } = query.timeBucket
        expressions.set(as, dialect.timeBucket(columnExpression(field), chart?.unit ?? unit))
    }
    for (const { field, fn, as } of query.aggregates ?? []) {
        const column = columnExpression(field)
        expressions.set(as, fn === "countDistinct" ? `COUNT(DISTINCT ${column})` : `${functions[fn]}(${column})`)
    }
    const expression = (field: string) => expressions.get(field) ?? columnExpression(field)
    const parameters: QueryParameter[] = dataset?.parameters ?? []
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

    const physical = (name: string) => physicalTable(source.engine, qualifier, tables.find(t => t.name === name)!, access)
    let from = dataset ? `(${dataset.sql}) AS result_set` : physical(table.name)
    if (relation) {
        // Put the primary key first so SQLite uses its collation for a text comparison.
        const on = relation.mappings.map(({ from, to }) => `t.${quote(to!)} = s.${quote(from)}`).join(" AND ")
        const row = rowPredicate(access, tables.find(t => t.name === relation.toTable)!, source.engine, bind, "t.")
        from += ` AS s LEFT JOIN ${physical(relation.toTable)} AS t ON ${on}` + (row ? " AND " + row : "")
    }
    const where = query.filters.map((filter) => predicate(filter, !!dataset && filter.operator !== "contains" &&
        outputTable.columns.some(column => column.name === filter.field && ["number", "integer"].includes(datasourceFieldType(column.type, source.engine) ?? ""))))
    if (!dataset) {
        const row = rowPredicate(access, table, source.engine, bind, relation || related ? "s." : "")
        if (row) where.push(row)
    }
    function appendSelection(selection: ReturnType<typeof resolveChartLink>, target: string, conditions: string[], field: (name: string) => string) {
        const policy = policyTable(access, target)
        const { filters, column, range, value } = selection
        allowField(policy, column.name, "filter")
        for (const filter of filters) {
            allowField(policy, filter.field, "filter")
            conditions.push(predicate(filter, false, field(filter.field)))
        }
        if (range) {
            const bucket = dialect.timeBucket(field(column.name), range.hourly ? "hour" : "day")
            conditions.push(`${bucket} >= ${bind(range.from)} AND ${bucket} ${range.final ? "<=" : "<"} ${bind(range.until)}`)
        } else {
            conditions.push(ruleSql({ field: column.name, operator: "eq", exact: true, values: [value] }, column.type,
                { dialect, bind, engine: source.engine, expression: field }))
        }
    }
    if (linked) appendSelection(linked, table.name, where, columnExpression)
    if (chart?.from && chart.to && query.timeBucket) {
        // Intersect the inclusive calendar days with the original input rows, before any aggregation.
        const day = dialect.day(columnExpression(query.timeBucket.field))
        where.push(`${day} BETWEEN ${bind(chart.from)} AND ${bind(chart.to)}`)
    }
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
        allowField(policyTable(access, table.name), childField, "join")
        allowField(policyTable(access, parentTable), keyField, "join")
        if (parent?.link) {
            // Check the selected grouping on the same authorized parent row as the relationship and key.
            const selection = resolveChartLink(parent.link, parent.query, source, tables, { keyed: true })
            appendSelection(selection, parentTable, conditions, name => `p.${quote(name)}`)
        }
        const row = rowPredicate(access, tables.find(t => t.name === parentTable)!, source.engine, bind, "p.")
        if (row) conditions.push(row)
        where.push(`EXISTS (SELECT 1 FROM ${physical(parentTable)} AS p WHERE ${conditions.join(" AND ")})`)
    }
    // Grouped results must filter projected values after aggregation. Bind in SQL order, including positional dialects.
    const context = { engine: source.engine, dialect, bind, expression }
    if (options && !grouped) where.push(...tableConditions(options, outputTable, context))
    if (where.length) from += ` WHERE ${where.join(" AND ")}`
    if (query.groupBy?.length) from += ` GROUP BY ${query.groupBy.map(expression).join(", ")}`
    const having = query.having?.map((filter) => predicate(filter, true)) ?? []
    if (options && grouped) having.push(...tableConditions(options, outputTable, context))
    if (having.length) from += ` HAVING ${having.join(" AND ")}`

    // MySQL groups by session calendar. Keep the source wall time in the matching detail
    // column so the driver cannot convert an early morning registration to the previous UTC day.
    const selected = query.fields.map((field) => {
        const value = expression(field)
        if (!derived && source.engine === "mysql" && linked?.range && linked.column.name === field &&
            /^(datetime|timestamp)\b/i.test(linked.column.type)) {
            return `CAST(${value} AS CHAR) AS ${quote(field)}`
        }
        return targetFields.has(field) || expressions.has(field) ? `${value} AS ${quote(field)}` : value
    })
    if (relation && !derived && resultMode === "rows") {
        const key = relation.mappings[0]!.to!
        selected.push(`CASE WHEN t.${quote(key)} IS NOT NULL THEN 1 ELSE 0 END AS ${quote(getLookupMatchField(query.fields))}`)
    }
    const projection = `${query.distinct ? "DISTINCT " : ""}${selected.join(", ")} FROM ${from}`
    if (resultMode === "count" || resultMode === "tableTotal") {
        // Retain the table projection for the same column grants and result cardinality, before ordering or paging.
        const data = derived || resultMode === "tableTotal" ? `(SELECT ${projection}) AS result_rows` : from
        return { sql: `SELECT${selectHint} COUNT(*) AS ${quote("count")} FROM ${data}`, parameters }
    }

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
    const order = ordering.length ? ` ORDER BY ${ordering.join(", ")}` : ""
    const page = `LIMIT ${(options?.pageSize ?? query.limit) + Number(pageInfo)} OFFSET ${query.offset}`
    return { sql: `SELECT${selectHint} ${projection}${order} ${page}`, parameters, ...(masks?.size && { masks }) }
}
