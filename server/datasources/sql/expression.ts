import { identifier, list, literal, node, reject, type Node } from "./syntax.js"
import type { QueryParameter } from "../contracts.js"

export type Expression = { sql: string; type: string; origin?: { table: string; field: string } }
type Scope = {
    resolve: (input: Node) => Expression
    bind: (value: QueryParameter) => string
    subquery: (input: unknown, left: Expression) => Expression
}

const comparisons = ["AND", "OR", "=", "!=", "<>", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IS", "IS NOT"]
const arithmetic = ["+", "-", "*", "/", "%"]
const aggregates = ["SUM", "AVG", "COUNT", "MIN", "MAX"]
const functions = ["LOWER", "UPPER", "LENGTH", "TRIM", "COALESCE", "NULLIF", "ABS", "ROUND", "DATE", "REPLACE"]
const windows = ["ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD"]

export function direction(value: unknown) {
    if (value == null || value === "ASC") return "ASC"
    if (value === "DESC") return value
    reject()
}

type Visit = (value: unknown) => Expression

function binaryExpression(value: Node, scope: Scope, visit: Visit): Expression {
    node(value, "type left right operator parentheses")
    const operator = identifier(value.operator)
    const operand = visit(value.left)
    const left = operand.sql
    let right: string
    if (["IN", "NOT IN", "BETWEEN", "NOT BETWEEN"].includes(operator)) {
        const items = node(value.right, "type value")
        if (items.type !== "expr_list") reject()
        const range = operator.endsWith("BETWEEN")
        const args = list(items.value, range ? 2 : 100, range ? 2 : 1).map(item =>
            node(item).ast && !range && list(items.value).length === 1 ? scope.subquery(item, operand).sql : visit(item).sql)
        right = range ? args.join(" AND ") : "(" + args.join(", ") + ")"
    } else {
        if (!comparisons.includes(operator) && !arithmetic.includes(operator)) reject()
        if (operator.startsWith("IS") && node(value.right).type !== "null") reject()
        right = visit(value.right).sql
    }
    return { sql: `(${left} ${operator} ${right})`, type: arithmetic.includes(operator) ? "numeric" : "boolean" }
}

function caseExpression(value: Node, visit: Visit): Expression {
    node(value, "type args parentheses")
    let type = ""
    const branches = list(value.args, 16).map(input => {
        const part = node(input, "type cond result")
        if (part.type !== "when" && part.type !== "else") reject()
        const condition = part.type === "when" ? "WHEN " + visit(part.cond).sql : "ELSE"
        const result = visit(part.result)
        if (type && result.type && type !== result.type) type = "text"
        else type ||= result.type
        return condition + (part.type === "when" ? " THEN " : " ") + result.sql
    })
    return { sql: "CASE " + branches.join(" ") + " END", type: type || "text" }
}

function validateArity(name: string, count: number, window: boolean) {
    const arity = ["ROW_NUMBER", "RANK", "DENSE_RANK"].includes(name) ? [0]
        : name === "REPLACE" ? [3] : name === "NULLIF" ? [2] : name === "ROUND" ? [1, 2]
        : window ? [1, 2, 3] : [1]
    if (name === "COALESCE" ? count < 2 : !arity.includes(count)) reject("函数参数数量不正确。")
}

function windowClause(overInput: unknown, window: boolean, visit: Visit): string {
    const over = node(overInput, "type as_window_specification")
    const spec = node(node(over.as_window_specification, "window_specification parentheses").window_specification, "partitionby orderby")
    const partition = spec.partitionby ? "PARTITION BY " + list(spec.partitionby, 8).map(p => visit(node(p, "expr").expr).sql).join(", ") : ""
    const order = spec.orderby ? "ORDER BY " + list(spec.orderby, 8).map(p => {
        const part = node(p, "expr type")
        return visit(part.expr).sql + " " + direction(part.type)
    }).join(", ") : ""
    if (!order && window) reject("排名和前后行函数需要明确排序。")
    return " OVER (" + [partition, order].filter(Boolean).join(" ") + ")"
}

function functionExpression(value: Node, visit: Visit): Expression {
    node(value, "type name args over parentheses")
    const aggregate = value.type === "aggr_func"
    const name = identifier(aggregate ? value.name : node(list(node(value.name, "name").name, 1)[0]).value).toUpperCase()
    const window = windows.includes(name)
    if (aggregate ? !aggregates.includes(name) : !functions.includes(name) && !window) reject("此函数未开放，请使用支持的统计、日期或文本函数。")
    const args = node(value.args, aggregate ? "expr distinct" : "type value")
    if (args.distinct != null && args.distinct !== "DISTINCT") reject()
    const inputs = aggregate ? [args.expr] : list(args.value, 16, 0)
    validateArity(name, inputs.length, window)
    const parts = inputs.map(item => name === "COUNT" && node(item).type === "star" ?
        { sql: "*", type: "integer" } : visit(item))
    let sql = name + "(" + (args.distinct ? "DISTINCT " : "") + parts.map(p => p.sql).join(", ") + ")"
    if (value.over) {
        if (!aggregate && !window) reject()
        sql += windowClause(value.over, window, visit)
    } else if (window) reject()
    const type = ["ROW_NUMBER", "RANK", "DENSE_RANK", "COUNT", "LENGTH"].includes(name) ? "integer"
        : ["SUM", "AVG", "ROUND", "ABS"].includes(name) ? "numeric" : name === "DATE" ? "date"
        : ["LOWER", "TRIM", "UPPER", "REPLACE"].includes(name) ? "text" : parts[0]?.type || "text"
    return { sql, type }
}

export function expression(input: unknown, scope: Scope, depth = 0): Expression {
    if (depth > 24) reject("表达式嵌套过深。")
    const visit = (value: unknown) => expression(value, scope, depth + 1)
    const value = node(input)
    if (value.type === "column_ref") return scope.resolve(value)
    if (value.type === "binary_expr") return binaryExpression(value, scope, visit)
    if (value.type === "case") return caseExpression(value, visit)
    if (value.type === "function" || value.type === "aggr_func") return functionExpression(value, visit)
    const scalar = literal(input)
    if (scalar === null) return { sql: "NULL", type: "" }
    return { sql: scope.bind(scalar), type: typeof scalar === "string" ? "text" : typeof scalar === "boolean" ? "boolean" : "numeric" }
}
