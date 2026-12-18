import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { apiOperationSchema, apiSourceSchema } from "../../shared/schemas/api-source.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryModel } from "../../shared/schemas/workspace-query.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { validateQueryBinding } from "../../server/workspaces/runtime-validation.js"
import { describeStatement } from "../../server/ai/tools/propose-sql.js"

const id = randomUUID()
const revision = "d".repeat(64)
const q = { id: "a", datasourceId: id, table: "users", fields: ["name"], api: { revision } }
const op = { id: "users", name: "名单", kind: "read", method: "GET", enabled: true, ai: true, automatic: false,
    path: "/users", inputs: [], result: [], fields: [{ key: "name", type: "string", path: ["name"] }], page: { kind: "none" } }

test("the saved wire representation stays stable while each query family exposes its own options", () => {
    const stored = querySchema.parse(q)
    assert.deepEqual(stored, { ...q, limit: 50, offset: 0, filters: [] })
    assert.deepEqual(queryModel(stored), { kind: "api", query: { ...q, limit: 50 } })
    const base = { ...stored, api: undefined }
    assert.equal(queryModel(base).kind, "structured")
    assert.equal(queryModel({ ...base, sql: "SELECT name FROM users" }).kind, "sql")
    const tables = [{ name: q.table, columns: [{ name: "name", type: "TEXT" }], api: {
        revision, automatic: false, pagination: "none" as const, total: false, inputs: [], sort: [],
    } }]
    for (const engine of ["rest", "graphql"] as const) {
        assert.deepEqual(resolveQueryTable(stored, tables, engine).outputTable.columns, tables[0]!.columns)
        assert.throws(() => resolveQueryTable({ ...stored, fields: ["name", "name"] }, tables, engine))
        assert.throws(() => resolveQueryTable({ ...stored, api: { revision: "a".repeat(64) } }, tables, engine))
        assert.throws(() => resolveQueryTable(base, tables, engine))
    }
    assert.throws(() => resolveQueryTable(stored, tables, "sqlite"))
    assert.throws(() => resolveQueryTable({ ...base, sql: "SELECT name FROM users", groupBy: ["name"] }, tables, "sqlite"))
})

test("API operations require explicit identity, pagination inputs and a manual write path", () => {
    const source = { name: "Source", endpoint: "https://example.test", auth: { kind: "none" }, operations: [op] }
    for (const engine of ["rest", "graphql"]) {
        assert.ok(apiSourceSchema.safeParse({ ...source, engine }).success)
        assert.ok(!apiSourceSchema.safeParse({ ...source, engine, operations: [op, op] }).success)
    }
    for (const patch of [{ kind: "write", method: "POST", automatic: true }, { page: { kind: "cursor" } },
        { identity: "no" }, { fields: [] }, { id: "__proto__" }]) assert.ok(!apiOperationSchema.safeParse({ ...op, ...patch }).success)
})

test("managed order inputs are optional scalar text and always accept each UI value", () => {
    const ordered = { ...op, inputs: [{ key: "by", type: "string" }, { key: "direction", type: "string" }],
        order: { field: "by", direction: "direction", allowed: ["name"] } }
    assert.ok(apiOperationSchema.safeParse(ordered).success)
    for (const patch of [{ list: true }, { type: "integer" }, { required: true }, { location: "path" }, { choices: ["ASC", "DESC"] }]) {
        assert.ok(!apiOperationSchema.safeParse({ ...ordered, inputs: [ordered.inputs[0], { ...ordered.inputs[1], ...patch }] }).success)
    }
    assert.ok(!apiOperationSchema.safeParse({ ...ordered, kind: "write", method: "POST" }).success)
    assert.ok(!apiOperationSchema.safeParse({ ...op, fields: [...op.fields, { ...op.fields[0], key: "alias", mask: true }] }).success)
})

test("a dataset binding cannot exchange a database and an API source or splice SQL into HTTP", () => {
    const doc = { title: "列表", queries: [q], components: [{ id: "b", type: "table", title: "人员", queryId: "a" }] }
    assert.ok(workspaceDocumentSchema.safeParse({ ...doc, version: 2 }).success)
    assert.ok(!workspaceDocumentSchema.safeParse({ ...doc, version: 1 }).success)
    for (const extra of [{ sql: "SELECT name FROM users" }, { offset: 1 }, { distinct: true }, { api: { revision, url: "/" } },
        { filters: [{ field: "name", operator: "eq", value: "x" }] }, { orderBy: { field: "name", direction: "asc" } },
        { lookup: { relationId: randomUUID(), fields: [{ field: "name", as: "label" }] } }]) {
        assert.ok(!querySchema.safeParse({ ...q, ...extra }).success)
    }
    for (const engine of ["rest", "graphql", "sqlite"] as const) {
        const sources = new Map([[id, { engine, primaryKeyTables: [], tables: [{ name: "users", columns: [{ name: "name", type: "TEXT" }],
            api: { revision, pagination: "none" as const, inputs: [], automatic: false, sort: [], total: false } }] }]])
        assert.throws(() => validateQueryBinding(querySchema.parse(engine === "sqlite" ? q : { ...q, api: undefined }), sources))
        if (engine === "sqlite") continue
        assert.throws(() => validateQueryBinding(querySchema.parse({ ...q, api: { revision: "b".repeat(64) } }), sources))
        assert.ok(!describeStatement(sources, id, "SELECT name FROM users").ok)
    }
})
