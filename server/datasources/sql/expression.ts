import { identifier, list, literal, node, reject, type Node } from "./syntax.js"
import { datasourceFieldType, isDateTime } from "../field-capabilities.js"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { QueryParameter } from "../contracts.js"

export type Expression = { sql: string; type: string; origin?: { table: string; field: string } }
type Scope = {
    engine: DatasourceEngine
    resolve: (input: Node) => Expression
    bind: (value: QueryParameter) => string
    functions?: Map<string, Expression>
    parameter: (name: string) => QueryParameter
    subquery: (input: unknown, left: Expression) => Expression
}

const comparisons = ["AND", "OR", "=", "!=", "<>", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IS", "IS NOT"]
const arithmetic = ["+", "-", "*", "/", "%"]
const aggregates = ["SUM", "AVG", "COUNT", "MIN", "MAX"]
const functions = ["LOWER", "UPPER", "LENGTH", "TRIM", "COALESCE", "NULLIF", "ABS", "ROUND", "DATE", "REPLACE",
    "CONCAT", "SUBSTR", "CURRENT_DATE", "CURRENT_TIMESTAMP", "CURRENT_TIME"]
const postgres = ["DATE_TRUNC", "DATE_PART", "TO_CHAR", "NOW", "CHAR_LENGTH"]
const mysql = ["DATE_FORMAT", "CURDATE", "DATE_SUB", "DATE_ADD", "DATEDIFF", "YEAR", "MONTH", "DAY",
    "NOW", "IFNULL", "CHAR_LENGTH", "TIMESTAMP", "IF"]
const sqlite = ["STRFTIME", "DATETIME", "JULIANDAY", "UNIXEPOCH", "IFNULL"]
const windows = ["ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD"]
const units = ["YEAR", "QUARTER", "MONTH", "WEEK", "DAY", "HOUR", "MINUTE", "SECOND", "DOW", "DOY", "EPOCH"]

export function direction(value: unknown) {
    if (value == null || value === "ASC") return "ASC"
    if (value === "DESC") return value
    reject()
}

type Visit = (value: unknown) => Expression

function binaryExpression(value: Node, scope: Scope, visit: Visit, root: boolean): Expression {
    node(value, "type left right operator parentheses")
    if (typeof value.operator !== "string") reject()
    const operator = value.operator.toUpperCase()
    const operand = visit(value.left)
    const left = operand.sql
    let right: string
    let type = "boolean"
    if (["IN", "NOT IN", "BETWEEN", "NOT BETWEEN"].includes(operator)) {
        const items = node(value.right, "type value")
        if (items.type !== "expr_list") reject()
        const range = operator.endsWith("BETWEEN")
        const args = list(items.value, range ? 2 : 100, range ? 2 : 1).map(item =>
            node(item).ast && !range && list(items.value).length === 1 ? scope.subquery(item, operand).sql : visit(item).sql)
        right = range ? args.join(" AND ") : "(" + args.join(", ") + ")"
    } else if (operator === "IS" || operator === "IS NOT") {
        const flag = literal(value.right)
        if (flag !== null && typeof flag !== "boolean") reject()
        right = flag === null ? "NULL" : flag ? "TRUE" : "FALSE"
    } else {
        const concat = operator === "||" && scope.engine !== "mysql"
        const ilike = (operator === "ILIKE" || operator === "NOT ILIKE") && scope.engine === "postgresql"
        if (!comparisons.includes(operator) && !arithmetic.includes(operator) && !concat && !ilike) reject("此 SQL 运算符尚不支持。")
        const rhs = visit(value.right)
        right = rhs.sql
        if (concat) type = "text"
        if (arithmetic.includes(operator)) type = rhs.type === "interval" && isDateTime(operand.type) ? "timestamp" : "numeric"
    }
    // The parser can give AND, OR, concatenation and comparisons a different
    // precedence than the engine. Preserve the written order and only explicit
    // grouping within an expression. Wrap the whole predicate for composition.
    const sql = left + " " + operator + " " + right
    return { sql: root || value.parentheses ? "(" + sql + ")" : sql, type }
}

function caseExpression(value: Node, engine: DatasourceEngine, visit: Visit): Expression {
    node(value, "type expr args parentheses")
    let type = ""
    const branches = list(value.args, 16).map(input => {
        const part = node(input, "type cond result")
        if (part.type !== "when" && part.type !== "else") reject()
        const condition = part.type === "when" ? "WHEN " + visit(part.cond).sql : "ELSE"
        const result = visit(part.result)
        if (type && result.type && type !== result.type) {
            type = [type, result.type].every(t => {
                const kind = datasourceFieldType(t, engine)
                return kind === "integer" || kind === "number"
            }) ? "numeric" : "text"
        } else type ||= result.type
        return condition + (part.type === "when" ? " THEN " : " ") + result.sql
    })
    return { sql: "CASE " + (value.expr ? visit(value.expr).sql + " " : "") + branches.join(" ") + " END", type: type || "text" }
}

function windowClause(overInput: unknown, window: boolean, visit: Visit): string {
    const over = node(overInput)
    const spec = over.as_window_specification
        ? node(node(node(over, "type as_window_specification").as_window_specification,
            "window_specification parentheses").window_specification, "partitionby orderby")
        : node(over, "partitionby orderby")
    const partition = spec.partitionby ? "PARTITION BY " + list(spec.partitionby, 8).map(p => visit(node(p, "type expr").expr).sql).join(", ") : ""
    const order = spec.orderby ? "ORDER BY " + list(spec.orderby, 8).map(p => {
        const part = node(p, "expr type")
        return visit(part.expr).sql + " " + direction(part.type)
    }).join(", ") : ""
    if (!order && window) reject("排名和前后行函数需要明确排序。")
    return " OVER (" + [partition, order].filter(Boolean).join(" ") + ")"
}

function resultType(name: string, parts: Expression[]) {
    if (["ROW_NUMBER", "RANK", "DENSE_RANK", "COUNT", "LENGTH", "CHAR_LENGTH", "YEAR", "MONTH", "DAY", "DATEDIFF", "UNIXEPOCH"].includes(name)) return "integer"
    if (["SUM", "AVG", "ROUND", "ABS", "DATE_PART", "JULIANDAY"].includes(name)) return "numeric"
    if (["DATE", "CURDATE", "CURRENT_DATE"].includes(name)) return "date"
    if (["NOW", "CURRENT_TIMESTAMP", "DATE_TRUNC", "DATETIME", "DATE_ADD", "DATE_SUB", "TIMESTAMP"].includes(name)) return "timestamp"
    if (["MIN", "MAX", "NULLIF", "COALESCE", "IFNULL", "LAG", "LEAD"].includes(name)) return parts.find(part => part.type)?.type || "text"
    if (name === "IF") return parts[1]?.type || "text"
    return "text"
}

function functionExpression(value: Node, scope: Scope, visit: Visit): Expression {
    node(value, "type name args over parentheses filter")
    const aggregate = value.type === "aggr_func"
    const name = identifier(aggregate || value.type === "window_func"
        ? value.name : node(list(node(value.name, "name").name, 1)[0], "type value").value).toUpperCase()
    const window = windows.includes(name)
    const dialect = scope.engine === "postgresql" ? postgres : scope.engine === "mysql" ? mysql : sqlite
    if (aggregate ? !aggregates.includes(name) : !functions.includes(name) && !window && !dialect.includes(name)) {
        const supported = aggregate ? aggregates : [...functions, ...dialect, ...aggregates, ...windows]
        reject("当前方言未开放此函数。可用" + (aggregate ? "聚合" : "") + "函数：" + supported.join("、") + "。")
    }
    if (name === "CURRENT_DATE" || name === "CURRENT_TIMESTAMP" || name === "CURRENT_TIME") {
        if (value.over || value.filter || (value.args && list(node(value.args, "type value").value, 0, 0).length)) reject()
        return { sql: name, type: resultType(name, []) }
    }
    const args = value.args ? node(value.args, aggregate ? "expr distinct" : "type value") : { value: [], distinct: undefined, expr: undefined }
    if (args.distinct != null && args.distinct !== "DISTINCT") reject()
    const inputs = aggregate ? [args.expr] : list(args.value, 16, 0)
    const parts: Expression[] = inputs.map(item => name === "COUNT" && node(item).type === "star" ?
        { sql: "*", type: "integer" } : visit(item))
    if (name === "SUM" || name === "AVG") {
        const type = datasourceFieldType(parts[0]!.type, scope.engine)
        if (type !== "number" && type !== "integer") reject(name + " 需要数值参数，请核对列类型或显式转换为数值。")
    }
    let sql = name + "(" + (args.distinct ? "DISTINCT " : "") + parts.map(p => p.sql).join(", ") + ")"
    if (value.filter) {
        if (!aggregate || scope.engine === "mysql") reject()
        sql += " FILTER (WHERE " + visit(node(value.filter, "keyword parentheses where").where).sql + ")"
    }
    if (value.over) {
        if (!aggregate && !window) reject()
        sql += windowClause(value.over, window, visit)
    } else if (window) reject("窗口函数需要 OVER 子句。")
    return { sql, type: resultType(name, parts) }
}

function castExpression(value: Node, visit: Visit): Expression {
    node(value, "type keyword expr symbol target parentheses")
    const target = node(list(value.target, 1)[0], "dataType length scale parentheses suffix")
    const name = identifier(target.dataType).toUpperCase()
    if (!["INTEGER", "INT", "BIGINT", "SMALLINT", "REAL", "DOUBLE", "FLOAT", "NUMERIC", "DECIMAL", "TEXT", "VARCHAR", "CHAR",
        "UNSIGNED", "SIGNED", "DATE", "DATETIME", "TIMESTAMP", "BOOLEAN", "UUID"].includes(name)) reject("CAST 目标类型不受支持。")
    if (target.suffix != null) list(target.suffix, 0, 0)
    const { length, scale } = target
    if (length != null && (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > 4000)) reject()
    if (scale != null && (typeof length !== "number" || typeof scale !== "number" || !Number.isInteger(scale) || scale < 0 || scale > length)) reject()
    const size = length == null ? "" : "(" + length + (scale == null ? "" : ", " + scale) + ")"
    const type = name === "SIGNED" || name === "UNSIGNED" ? "integer" : name.toLowerCase()
    return { sql: "CAST(" + visit(value.expr).sql + " AS " + name + size + ")", type }
}

function timeExpression(value: Node, scope: Scope, visit: Visit): Expression {
    if (value.type === "extract") {
        const args = node(node(value, "type args parentheses").args, "field source")
        const unit = identifier(args.field).toUpperCase()
        if (!units.includes(unit)) reject("EXTRACT 的单位不受支持。")
        return { sql: "EXTRACT(" + unit + " FROM " + visit(args.source).sql + ")", type: "numeric" }
    }
    if (value.type === "interval") {
        node(value, "type expr unit parentheses")
        const unit = value.unit ? identifier(value.unit).toUpperCase() : ""
        if (unit && !units.includes(unit)) reject("INTERVAL 的单位不受支持。")
        const argument = visit(value.expr).sql
        if (scope.engine === "postgresql" && !unit) return { sql: "CAST(" + argument + " AS INTERVAL)", type: "interval" }
        if (scope.engine === "mysql" && unit) return { sql: "INTERVAL " + argument + " " + unit, type: "interval" }
        reject("请使用目标数据库的 INTERVAL 语法。")
    }
    node(value, "type value parentheses")
    if (typeof value.value !== "string" || (value.type !== "date" && value.type !== "timestamp")) reject()
    return { sql: "CAST(" + scope.bind(value.value) + " AS " + value.type.toUpperCase() + ")", type: value.type }
}

export function expression(input: unknown, scope: Scope, depth = 0): Expression {
    if (depth > 24) reject("表达式嵌套过深。")
    const visit = (value: unknown) => expression(value, scope, depth + 1)
    const value = node(input)
    if (value.type === "column_ref" || (value.type === "double_quote_string" && (scope.engine === "sqlite" || scope.engine === "file"))) {
        return scope.resolve(value)
    }
    if (value.type === "binary_expr") return binaryExpression(value, scope, visit, depth === 0)
    if (value.type === "case") return caseExpression(value, scope.engine, visit)
    if (value.type === "cast") return castExpression(value, visit)
    if (value.type === "extract" || value.type === "interval" || value.type === "date" || value.type === "timestamp") return timeExpression(value, scope, visit)
    if (value.type === "function" && scope.functions) {
        // PostgreSQL compares parameter identities when a grouping expression
        // reappears in a window. Share only identical calls in the same scope.
        const key = JSON.stringify(value)
        const previous = scope.functions.get(key)
        if (previous) return { ...previous }
        const result = functionExpression(value, scope, visit)
        scope.functions.set(key, { ...result })
        return result
    }
    if (value.type === "function" || value.type === "aggr_func" || value.type === "window_func") return functionExpression(value, scope, visit)
    const named = value.type === "param"
    const scalar = named ? scope.parameter(identifier(node(value, "type value parentheses").value)) : literal(input)
    if (scalar === null && !named) return { sql: "NULL", type: "" }
    const decimal = value.type === "number" && typeof value.value === "string" && /^-?\d+\.\d+$/.test(value.value) ? value.value : undefined
    const type = typeof scalar === "string" ? "text" : typeof scalar === "boolean" ? "boolean" : scalar === null ? "" :
        decimal || !Number.isInteger(scalar) ? "numeric" : scalar < -2147483648 || scalar > 2147483647 ? "bigint" : "integer"
    const sqlite = scope.engine === "sqlite" || scope.engine === "file"
    const placeholder = scope.bind(decimal && !sqlite ? decimal : scalar)
    let sql = placeholder
    // The driver's JS number is a double. Preserve native decimal scale, integer
    // division and CASE typing when converting a SQL literal into a parameter.
    if (scope.engine === "postgresql" && type && type !== "text") sql = "CAST(" + placeholder + " AS " + type + ")"
    if (scope.engine === "mysql" && decimal) {
        const scale = decimal.length - decimal.indexOf(".") - 1
        const precision = decimal.replace(/[-.]/g, "").length
        if (scale > 30 || precision > 65) reject("小数超出目标数据库支持的精度，请使用显式转换。")
        sql = "CAST(" + placeholder + " AS DECIMAL(" + precision + "," + scale + "))"
    } else if (!named && scope.engine === "mysql" && (type === "integer" || type === "bigint")) {
        sql = "CAST(" + placeholder + " AS SIGNED)"
    } else if (!named && sqlite && (type === "integer" || type === "bigint" || type === "boolean")) {
        // Unary + removes CAST affinity. TEXT '01' must not compare equal to
        // an integer literal just because the bound value needed a cast.
        sql = "(+CAST(" + placeholder + " AS INTEGER))"
    }
    return { sql, type }
}
