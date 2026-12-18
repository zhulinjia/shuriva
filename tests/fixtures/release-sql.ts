import assert from "node:assert/strict"
import { compileDataset } from "../../server/datasources/sql/select.js"
import { list, literal, node, parseStatement, type Node } from "../../server/datasources/sql/syntax.js"
import { ServiceError } from "../../server/errors.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { ReleaseDataset } from "./release-data.js"

type Reference = Partial<WorkspaceQuery> & { fields: string[] }

function conditions(input: unknown): WorkspaceQuery["filters"] {
    if (!input) return []
    const expr = node(input)
    assert.equal(expr.type, "binary_expr")
    if (expr.operator === "AND") return [...conditions(expr.left), ...conditions(expr.right)]
    const operators = { "=": "eq", "<": "lt", ">=": "gte" } as const
    const op = expr.operator
    assert.ok(op === "=" || op === "<" || op === ">=")
    const column = node(expr.left)
    assert.equal(column.type, "column_ref")
    const value = literal(expr.right)
    return [{ field: String(column.column), operator: operators[op], value }]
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
export function sqlFields(d: ReleaseDataset, actual: WorkspaceQuery, expected: Reference) {
    try {
        return readShape(d, actual, expected)
    } catch (error) {
        // A valid, more general query can fall outside the reference task's simple SQL shapes.
        // Keep runtime, provider and authorization failures outside this comparison.
        if (error instanceof ServiceError && error.reason === "sql_invalid") assert.fail("SQL 结构与基准任务不匹配。")
        throw error
    }
}

function readShape(d: ReleaseDataset, actual: WorkspaceQuery, expected: Reference) {
    assert.ok(actual.sql)
    const { tables, relations } = d.metadata
    const compiled = compileDataset(actual.sql, tables, "sqlite", relations)
    const statement = parseStatement(actual.sql)
    assert.ok(!statement.with && !statement._next && !statement.having)
    assert.equal(compiled.table.name, d.table)
    assert.deepEqual([...compiled.relations], expected.lookup ? [d.relationId] : [])
    const columns = list(statement.columns).map(c => node(c))
    const aliases = new Map<string, string>()
    const metric = expected.aggregates?.[0]
    for (const column of columns) {
        const expr = node(column.expr)
        const alias = String(column.as ?? expr.column)
        if (expr.type === "aggr_func") {
            assert.ok(metric && !expr.over)
            const arg = node(expr.args)
            const fn = metric.fn === "countDistinct" ? "COUNT" : metric.fn.toUpperCase()
            assert.equal(String(expr.name).toUpperCase(), fn)
            assert.equal(!!arg.distinct, metric.fn === "countDistinct")
            const operand = node(arg.expr)
            const countRows = fn === "COUNT" && metric.field === d.code && operand.type === "star"
            assert.ok(countRows || (operand.type === "column_ref" && operand.column === metric.field))
            aliases.set(metric.as, alias)
        } else {
            const source = compiled.origins.get(alias)
            if (source?.table === d.people) {
                const field = expected.lookup?.fields[0]
                assert.ok(field && source.field === field.field)
                aliases.set(field.as, alias)
            } else aliases.set(String(dimension(expr)), alias)
        }
    }
    const output = expected.fields.map(field => {
        const name = aliases.get(field)
        assert.ok(name)
        return name
    })
    assert.deepEqual([...actual.fields].sort(), [...output].sort())
    const groups = statement.groupby ? list(node(statement.groupby).columns).map(input => dimension(node(input))) : []
    if (metric) assert.deepEqual(groups, expected.groupBy)
    else if (expected.distinct) assert.ok(statement.distinct || (groups.length === 1 && groups[0] === expected.fields[0]))
    else assert.equal(groups.length, 0)
    const filters = [...conditions(statement.where), ...actual.filters]
    const orderBy = actual.orderBy ?? compiled.order[0]
    if (expected.orderBy) assert.deepEqual(orderBy, { ...expected.orderBy, field: aliases.get(expected.orderBy.field) })
    const limit = statement.limit ? Number(literal(list(node(statement.limit).value, 1)[0])) : actual.limit
    if (expected.limit) assert.equal(Math.min(actual.limit, limit), expected.limit)
    return { fields: output, filters }
}
