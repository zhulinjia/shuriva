import {
    tableQueryParamsSchema, WORKSPACE_QUERY_FILTER_LIMIT, type TableFilterRule, type TableQueryParams,
} from "../../shared/schemas/table-query.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { Datasource, QueryParameter, TableInfo } from "./contracts.js"
import type { sqlDialect } from "./dialects/sql.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { compareNumeric, invalidParams, parseFilterValue } from "./filter-values.js"
import { isDateTime } from "./query-binding.js"

export function validateTableQuery(input: TableQueryParams, query: WorkspaceQuery) {
    const parsed = tableQueryParamsSchema.safeParse(input)
    if (!parsed.success) invalidParams("表格筛选、排序或分页选项无效。")
    const { search, where, sorts } = parsed.data
    const rules = where?.groups.flatMap((group) => group.rules) ?? []
    if (query.filters.length + rules.length + Number(Boolean(search)) > WORKSPACE_QUERY_FILTER_LIMIT) {
        invalidParams("固定条件、表格筛选与搜索最多合计 20 项，请减少条件。")
    }
    const fields = new Set(query.fields)
    if (search?.fields.some((field) => !fields.has(field)) || sorts?.some(({ field }) => !fields.has(field)) ||
        rules.some(({ field }) => !fields.has(field))) {
        invalidParams("搜索、筛选和排序只能使用当前表格的查询输出字段。")
    }
    return parsed.data
}

type SqlContext = {
    engine: Datasource["engine"]
    dialect: ReturnType<typeof sqlDialect>
    expression: (field: string) => string
    bind: (value: QueryParameter) => string
}

export function containsSql(context: Pick<SqlContext, "dialect" | "bind">, field: string, value: string) {
    const text = value.replace(/[!%_]/g, "!$&")
    return `CAST(${field} AS ${context.dialect.textType}) LIKE ${context.bind(`%${text}%`)} ESCAPE '!'`
}

const comparison = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }

// Preserve saved exact comparisons without a JS date conversion or MySQL's lossy numeric coercion.
function exactTextExpression(field: string, columnType: string, engine: Datasource["engine"]) {
    const temporal = isDateTime(columnType) && columnType.trim().toLowerCase() !== "date"
    if (engine === "postgresql" && temporal) return `CAST(${field} AS TEXT)`
    if (engine === "mysql" && (temporal || /^(?:bigint|numeric|decimal|dec)\b/i.test(columnType.trim()))) {
        return `CAST(${field} AS CHAR)`
    }
}

export function ruleSql(rule: TableFilterRule, columnType: string, context: SqlContext) {
    const { engine, dialect, bind } = context
    const { operator, values = [] } = rule
    let field = context.expression(rule.field)
    if (operator === "isNull") return `${field} IS NULL`
    if (operator === "notNull") return `${field} IS NOT NULL`
    if (operator === "contains" || operator === "notContains") {
        const contains = containsSql(context, field, String(values[0]))
        return operator === "contains" ? contains : `NOT (${contains})`
    }

    if (operator === "eq" && columnType.trim().toLowerCase() === "uuid") {
        const value = values[0]
        if (typeof value !== "string" ||
            (engine === "postgresql" && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value))) {
            invalidParams("请填写有效的 UUID。")
        }
        return `${field} = ${bind(value)}`
    }

    const type = datasourceFieldType(columnType, engine) ?? (isDateTime(columnType) ? "date" : undefined)
    if (!type) invalidParams("此列不支持按值比较，请使用包含或空值条件。")
    const sqlite = engine === "sqlite" || engine === "file"
    if (rule.exact) {
        const value = values[0]!
        const scalar = exactTextExpression(field, columnType, engine)
        if (type === "date" && (sqlite || scalar)) {
            // SQLite also permits numeric timestamps and unformatted date-only values in DATETIME.
            if (typeof value !== "string" && !(sqlite && typeof value === "number")) invalidParams("精确时间筛选值无效。")
            return `${scalar ?? field} = ${bind(value)}`
        }
        if (scalar) return `${scalar} = ${bind(parseFilterValue(value, "number", engine))}`
        // Bind a SQLite REAL directly to round-trip the native double, without reparsing its decimal text.
        if (sqlite && type === "number" && typeof value === "number") return `${field} = ${bind(value)}`
    }
    // The day expression preserves the end of a selected calendar day for regular timestamp filters.
    if (type === "date" && columnType.trim().toLowerCase() !== "date") field = dialect.day(field)
    if (type === "boolean" && !["eq", "ne", "in", "notIn"].includes(operator)) invalidParams("布尔字段只能比较是否相等。")
    const typed = values.map((value) => {
        if (type === "text" && value === "") return value
        if (type === "boolean" && sqlite && (value === 0 || value === 1)) return value
        if (type === "boolean" && (value === "true" || value === "false")) return value === "true"
        return parseFilterValue(value, type, engine)
    })
    const placeholders = typed.map((value) => {
        const parameter = bind(value)
        // SQLite aggregate expressions have no column affinity. Cast exact decimal and BIGINT text on the parameter side.
        const numeric = (type === "integer" || type === "number") && typeof value === "string"
        return numeric && sqlite ? `CAST(${parameter} AS NUMERIC)` : parameter
    })
    if (operator === "in" || operator === "notIn") {
        return `${field} ${operator === "in" ? "IN" : "NOT IN"} (${placeholders.join(", ")})`
    }
    if (operator === "between") {
        const [from, to] = typed
        if ((type === "date" && String(from) > String(to)) ||
            ((type === "number" || type === "integer") && compareNumeric(from!, to!))) invalidParams("区间起始值不能大于结束值。")
        return `${field} BETWEEN ${placeholders[0]} AND ${placeholders[1]}`
    }
    return `${field} ${comparison[operator]} ${placeholders[0]}`
}

function grouped(parts: string[], join: "and" | "or") {
    return `(${parts.join(join === "and" ? " AND " : " OR ")})`
}

/** Keep each OR inside an AND operand so it can never relax a saved filter or an authorized relation. */
export function tableConditions(options: TableQueryParams, output: TableInfo, context: SqlContext): string[] {
    const { search, where } = options
    const conditions = []
    if (search) {
        conditions.push(grouped(search.fields.map((name) => containsSql(context, context.expression(name), search.value)), "or"))
    }
    if (where) {
        const types = new Map(output.columns.map(({ name, type }) => [name, type]))
        conditions.push(grouped(where.groups.map((group) => grouped(
            group.rules.map((rule) => ruleSql(rule, types.get(rule.field)!, context)), group.join,
        )), where.join))
    }
    return conditions
}
