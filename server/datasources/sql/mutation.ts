import type { QueryParameter } from "../contracts.js"
import { identifier, list, literal, node, parseStatement, reject } from "./syntax.js"

export type Condition = { field: string; operator: string; values: QueryParameter[] }
export type Mutation = {
    operation: "insert" | "update" | "delete"
    table: string
    columns: string[]
    rows: QueryParameter[][]
    conditions: Condition[]
}

type Operands = { field(value: unknown): string; scalar(value: unknown): QueryParameter }
const mutationOperands: Operands = {
    field(input) {
        const ref = node(input, "type column")
        if (ref.type !== "column_ref") reject()
        return identifier(ref.column)
    },
    scalar: literal,
}

// Both a mutation and a saved record query must be representable by exactly
// the same conjunction in the locked preview and in the approved write.
export function conditions(input: unknown, operands: Operands = mutationOperands, depth = 0): Condition[] {
    if (depth > 16) reject()
    const { type, operator, left, right } = node(input, "type operator left right parentheses")
    if (type !== "binary_expr") reject()
    if (operator === "AND") return [...conditions(left, operands, depth + 1), ...conditions(right, operands, depth + 1)]
    const field = operands.field(left)
    if (operator === "IN") {
        const values = node(right, "type value")
        if (values.type !== "expr_list") reject()
        return [{ field, operator, values: list(values.value).map(operands.scalar) }]
    }
    const value = operands.scalar(right)
    const supported = value === null ? ["IS", "IS NOT"] : ["=", "!=", "<>", ">", ">=", "<", "<="]
    if (typeof operator !== "string" || !supported.includes(operator)) reject("写入条件只支持字段比较、IN、IS NULL 和 AND。")
    return [{ field, operator, values: [value] }]
}

// No database handle or execution authority. The policy and the approved snapshot are bound later.
export function planMutation(sql: string): Mutation {
    const ast = parseStatement(sql)
    const operation = ast.type
    if (operation !== "insert" && operation !== "update" && operation !== "delete") reject("写入只支持 INSERT、UPDATE 或 DELETE。")
    const entry = node(list(ast.table, 1)[0], "table addition")
    const table = identifier(entry.table)
    let columns: string[] = []
    let rows: QueryParameter[][] = []
    if (operation === "insert") {
        node(ast, "type table columns values prefix")
        const values = node(ast.values, "type values")
        if (ast.prefix !== "into" || values.type !== "values") reject()
        columns = list(ast.columns).map(identifier)
        rows = list(values.values).map(item => {
            const row = node(item, "type value")
            if (row.type !== "expr_list") reject()
            return list(row.value, columns.length, columns.length).map(literal)
        })
    } else if (operation === "update") {
        node(ast, "type table set where")
        const assignments = list(ast.set).map(item => node(item, "column value"))
        columns = assignments.map(item => identifier(item.column))
        rows = [assignments.map(item => literal(item.value))]
    } else {
        node(ast, "type table from where")
        if (!entry.addition || node(list(ast.from, 1)[0], "table").table !== table) reject()
    }
    if (new Set(columns.map(name => name.toLowerCase())).size !== columns.length) reject("写入字段重复。")
    return { operation, table, columns, rows, conditions: ast.where == null ? [] : conditions(ast.where) }
}
