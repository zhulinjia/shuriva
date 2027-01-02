import { alignedTimeSql } from "./dialects/aligned-time.js"
import { ServiceError } from "../errors.js"
import { TABLE_EXPORT_LIMIT } from "../../shared/schemas/table-export.js"
import { allowField, policyTable } from "./access-policy.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { CompiledQuery, Datasource, QueryParameter, QueryResultMode, TableInfo } from "./contracts.js"
import { probeOutput, snapshotScan } from "./contracts.js"
import { compileDataset } from "./sql/select.js"
import { controlField } from "./field-capabilities.js"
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

const operators = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }

function boundCondition(resolved: ResolvedQuery, bind: (value: QueryParameter) => string) {
    const { dialect, engine } = resolved
    const predicate = (filter: Filter, table: TableInfo, field: string) => {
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
    function condition(filter: Filter, field: string, input: TableInfo) {
        const bound = resolved.bounds.get(filter)
        if (bound) {
            const column = field
            const base = periodBoundary(engine, bound, column, filter.operator === "gte" ? ">=" : "<", bind)
            if (!bound.gap) return base
            const left = periodBoundary(engine, { ...bound, instant: new Date(bound.gap.start) }, column, "<", bind)
            const right = periodBoundary(engine, { ...bound, instant: new Date(bound.gap.end) }, column, ">=", bind)
            return `(${base} AND (${left} OR ${right}))`
        }
        return predicate(filter, input, field)
    }
    return condition
}

// Component inputs bind before the SQL's own grouping. Table interactions bind to its outputs.
function boundDataset(context: ResolvedQuery, ownerBind?: (value: QueryParameter) => string): ResolvedQuery["dataset"] {
    const { bounds, dialect, base, access, tables, engine, relations, parent, related, linked } = context
    const owner = !!ownerBind
    const query = owner ? parent!.query : context.query
    const table = owner ? tables.find(t => t.name === query.table)! : base
    const { quote } = dialect
    const fixed = owner ? related!.filters : query.filters.filter(f => bounds.has(f) || query.inputs?.includes(f.field))
    const point = owner ? undefined : linked
    const inspect = owner ? undefined : context.inspection
    const child = owner ? undefined : related
    const bucket = !owner && query.timeAxis ? query.timeAxis : undefined
    if (!owner && !fixed.length && !point && !bucket && !inspect && !child) return context.dataset
    // Filters, bucket labels and point selections operate on the same physical source columns.
    const expression = (field: string) => {
        const index = table.columns.findIndex(c => c.name === field)
        if (index < 0) invalidParams("查询引用的源字段不可用。")
        return quote(table[snapshotScan] ? "c" + index : field)
    }
    const align = bucket && context.alignment?.length ? alignedTimeSql(engine, expression(bucket.field),
        table.columns.find(column => column.name === bucket.field)?.type ?? invalidParams("时间轴字段不可用。"), context.alignment) : undefined
    const predicate = (bind: (value: QueryParameter) => string) => {
        const condition = boundCondition(context, bind)
        const terms = [...fixed, ...point?.filters ?? []].map(filter => {
            if (access) allowField(policyTable(access, table.name), filter.field)
            return condition(filter, expression(filter.field), table)
        })
        if (child) {
            const { keyField, childField } = child.relation
            const parentDataset = boundDataset(context, bind)
            if (parentDataset.identity?.output !== keyField) invalidParams("关联查询必须包含映射键。")
            // The parent key defines the relationship's collation and affinity.
            // Keep the comparison in the base scan so childField need not be displayed.
            const alias = table.name.toLowerCase() === "linked_parent" ? "linked_parent_2" : "linked_parent"
            const key = alias + "." + quote(keyField)
            const reference = quote(table.name) + "." + quote(childField)
            terms.push("EXISTS (SELECT 1 FROM (" + parentDataset.sql + ") AS " + alias +
                " WHERE " + key + " = " + reference + " AND " + key + " = " + bind(child.key) + ")")
        }
        const inherited = inspect?.predicate?.(bind)
        if (inherited) terms.push("(" + inherited + ")")
        if (align) terms.push(...align.exclusions(bind))
        if (point) {
            const clause = point.predicate?.(bind)
            if (clause) terms.push("(" + clause + ")")
            const { column, range, value } = point
            if (!table.columns.some(c => c.name === column.name)) invalidParams("下钻字段不可用。")
            if (range) {
                const label = dialect.timeBucket(expression(column.name), range.clock ? "second" : "day")
                terms.push(`${label} >= ${bind(range.from)} AND ${label} ${range.final ? "<=" : "<"} ${bind(range.until)}`)
            } else {
                terms.push(ruleSql({ field: column.name, operator: "eq", exact: true, values: [value] }, column,
                    { dialect, bind, engine, expression }))
            }
        }
        return terms.join(" AND ")
    }
    if (bucket && access) allowField(policyTable(access, table.name), bucket.field)
    return compileDataset(query.sql, tables, engine, relations, dialect.qualifier, access, query.parameters, {
        table: table.name, parentBind: ownerBind,
        ...(fixed.length || point || inspect || child ? { predicate } : {}),
        ...(bucket && { bucket: { ...bucket, expression: align?.select ?? dialect.timeBucket(expression(bucket.field), context.chart?.unit ?? bucket.unit ?? "day") } }),
    })
}

function readBody(resolved: ResolvedQuery) {
    const { dialect, query, rowIdentity, options, outputTable, engine } = resolved
    const { quote } = dialect
    const dataset = boundDataset(resolved)
    const parameters = [...dataset.parameters]
    const bind = (value: QueryParameter) => dialect.parameter(parameters.push(value))
    const condition = boundCondition(resolved, bind)
    const where = query.filters
        .filter(f => !resolved.bounds.has(f) && !query.inputs?.includes(f.field))
        .map(f => condition(f, quote(f.field), outputTable))
    if (rowIdentity) where.push(`${quote(rowIdentity.field)} = ${bind(rowIdentity.value)}`)
    if (options) where.push(...tableConditions(options, outputTable, { engine, dialect, bind, expression: quote }))
    const from = `(${dataset.sql}) AS result_set` + (where.length ? " WHERE " + where.join(" AND ") : "")
    return { from, parameters, dataset }
}

function resultOrder({ query, dialect, options, base, engine }: ResolvedQuery, dataset: ResolvedQuery["dataset"]) {
    // An upstream order can use a different collation. Never reorder just one fetched window.
    if (dataset.position && base[snapshotScan]?.ordered) return " ORDER BY " + dialect.quote(dataset.position)
    const sorts = options?.sorts ?? (query.orderBy ? [query.orderBy] : dataset.order)
    const snapshot = engine === "file" || base.api || base[snapshotScan]
    const ordering = sorts.map(({ field, direction }) => {
        const output = dialect.quote(field)
        const temporal = snapshot && dataset.origins.get(field) && dataset.table.columns.some(c => c.name === field && c.type === "DATETIME")
        return `${temporal ? "shuriva_instant(" + output + ")" : output} ${direction.toUpperCase()}`
    })
    if (dataset.position) return " ORDER BY " + [...ordering, dialect.quote(dataset.position)].join(", ")
    // The logical API template omits the private position used to preserve response order.
    const tie = base.api && dataset.simple ? [] : query.identity ? [query.identity] : query.fields
    for (const name of tie) {
        if (!sorts.some(sort => sort.field === name)) ordering.push(...dialect.tieBreakers(dialect.quote(name)))
    }
    return ordering.length ? " ORDER BY " + ordering.join(", ") : ""
}

export function compileQuery(
    source: Datasource, input: WorkspaceQuery, tables: readonly TableInfo[],
    resultMode: QueryResultMode = "rows", relations: readonly QueryRelation[] = [], params: QueryOptions = {},
): CompiledQuery {
    const resolved = resolveQueryContext(source, input, tables, resultMode, relations, params)
    const { query, dialect, options, exportFields } = resolved
    const { from, parameters, dataset } = readBody(resolved)
    const { quote, selectHint } = dialect
    const sampled = params[probeOutput]
    const outputs = sampled === undefined ? exportFields ?? query.fields : [sampled]
    const select = "SELECT" + selectHint + " "
    let sql: string
    if (resultMode === "rows") {
        const page = exportFields ? dialect.page(TABLE_EXPORT_LIMIT + 1, 0) :
            dialect.page((options?.pageSize ?? query.limit) + Number(!!params.pageInfo), query.offset)
        sql = `${select}${outputs.map(quote).join(", ")} FROM ${from}${resultOrder(resolved, dataset)} ${page}`
    } else {
        sql = `${select}COUNT(*) AS ${quote("count")} FROM ${from}`
    }
    const compiled: CompiledQuery = { sql, parameters }
    if (exportFields) compiled.resultBudget = "tableExport"
    const zoned = (name: string) => resolved.base.columns.some(c => c.name === name && zonedTimestamp(source.engine, c.type))
    if (query.timeAxis && zoned(query.timeAxis.field) || resolved.linked?.range && zonedTimestamp(source.engine, resolved.linked.column.type) ||
        query.filters.some(filter => !resolved.bounds.has(filter) && zoned(filter.field))) {
        compiled.calendarZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    }
    params.inspect?.(resolved.visible)
    return compiled
}
