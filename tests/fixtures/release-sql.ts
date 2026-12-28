import assert from "node:assert/strict"
import { compileDataset } from "../../server/datasources/sql/select.js"
import { list, literal, node, parseRead, type Node } from "../../server/datasources/sql/syntax.js"
import { ServiceError } from "../../server/errors.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ReleaseDataset } from "./release-data.js"

function conditions(input: unknown, query: WorkspaceQuery): WorkspaceQuery["filters"] {
    if (!input) return []
    const expr = node(input)
    assert.equal(expr.type, "binary_expr")
    if (expr.operator === "AND") return [...conditions(expr.left, query), ...conditions(expr.right, query)]
    const operators = { "=": "eq", "<": "lt", ">=": "gte" } as const
    const op = expr.operator
    assert.ok(op === "=" || op === "<" || op === ">=")
    const column = node(expr.left)
    assert.equal(column.type, "column_ref")
    const right = node(expr.right)
    const value = right.type === "param" ? query.parameters?.[String(right.value)] : literal(right)
    assert.notEqual(value, undefined)
    return [{ field: String(column.column), operator: operators[op], value: value! }]
}

function dimension(expression: Node) {
    if (expression.type === "column_ref") return expression.column
    assert.equal(expression.type, "function")
    const name = node(list(node(expression.name).name, 1)[0]).value
    assert.equal(String(name).toUpperCase(), "DATE")
    const arg = node(list(node(expression.args).value, 1)[0])
    assert.equal(arg.type, "column_ref")
    assert.equal(arg.column, "opened_on")
    return arg.column
}

// Compare the supported analytical shapes by their physical inputs and operations.
// Only the normal component runtime can execute the candidate. The reference SQL never includes model input.
export function sqlFields(d: ReleaseDataset, actual: WorkspaceQuery, expected: WorkspaceQuery) {
    try {
        const reference = readShape(d, expected)
        const candidate = readShape(d, actual)
        assert.deepEqual(candidate.shape, reference.shape)
        const fields = expected.fields.map(field => {
            const source = reference.outputs.get(field)
            const result = [...candidate.outputs].find(([, value]) => value === source)
            assert.ok(result)
            return result[0]
        })
        assert.deepEqual([...actual.fields].sort(), [...fields].sort())
        return fields
    } catch (error) {
        if (error instanceof ServiceError && error.reason === "sql_invalid") assert.fail("SQL 结构与基准任务不匹配。")
        throw error
    }
}

function readShape(d: ReleaseDataset, query: WorkspaceQuery) {
    assert.ok(query.sql)
    const { tables, relations } = d.metadata
    const compiled = compileDataset(query.sql, tables, "sqlite", relations, "", undefined, query.parameters)
    const statement = parseRead(query.sql, "sqlite")
    assert.ok(!statement.with && !statement._next && !statement.having)
    assert.equal(compiled.table.name, d.table)
    assert.equal(query.offset, 0)
    const outputs = new Map<string, string>()
    for (const item of list(statement.columns)) {
        const column = node(item)
        const expr = node(column.expr)
        const alias = String(column.as ?? expr.column)
        const origin = compiled.origins.get(alias)
        const metric = compiled.annotations?.measures?.find(m => m.as === alias)
        if (metric) {
            // The fixture's business code is a non-null primary key.
            const key = metric.fn === "count" && metric.field === d.code ? "countRows:*" : metric.fn + ":" + metric.field
            outputs.set(alias, key)
        } else if (origin) outputs.set(alias, origin.table + "." + origin.field)
        else outputs.set(alias, d.table + "." + String(dimension(expr)))
    }
    const groups = compiled.annotations?.dimensions?.map(field => outputs.get(field))
    const unique = !!compiled.annotations?.unique || (!compiled.annotations?.measures && groups?.length === 1)
    const filters = [...conditions(statement.where, query), ...query.filters].sort((a, b) => a.field.localeCompare(b.field))
    const order = query.orderBy ?? compiled.order[0]
    const limit = statement.limit ? Number(literal(list(node(statement.limit).value, 1)[0])) : query.limit
    return { outputs, shape: {
        relations: [...compiled.relations], filters, unique, groups: unique ? undefined : groups,
        order: order && { ...order, field: outputs.get(order.field) }, limit: Math.min(query.limit, limit),
    } }
}
