import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { apiOperationSchema, apiSourceSchema } from "../../shared/schemas/api-source.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { validateQueryBinding, validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { testAccess } from "../fixtures/native-query.js"
import { describeStatement } from "../../server/ai/tools/propose-sql.js"

const id = randomUUID()
const revision = "d".repeat(64)
const q = { operation: queryOperation, id: "a", datasourceId: id, table: "users", sql: "SELECT name FROM users", fields: ["name"], api: { revision } }
const op = { id: "users", name: "名单", kind: "read", method: "GET", enabled: true, ai: true, automatic: false,
    path: "/users", inputs: [], result: [], fields: [{ key: "name", type: "string", path: ["name"] }], page: { kind: "none" } }

test("the saved wire representation stays stable while each query family exposes its own options", () => {
    const stored = querySchema.parse(q)
    assert.deepEqual(stored, { ...q, limit: 50, offset: 0, filters: [] })
    const base = { ...stored, api: undefined }
    assert.ok(!querySchema.shape.sql.isOptional())
    for (const input of [stored, base]) {
        for (const sql of [undefined, "", " "]) assert.ok(!querySchema.safeParse({ ...input, sql }).success)
    }
    assert.ok(querySchema.safeParse({ ...base, sql: "SELECT name FROM users" }).success)
    const tables = [{ name: q.table, columns: [{ name: "name", type: "TEXT" }], api: {
        revision, automatic: false, pagination: "none" as const, total: false, inputs: [], sort: [],
    } }]
    for (const engine of ["rest", "graphql"] as const) {
        assert.deepEqual(resolveQueryTable(stored, tables, engine).outputTable.columns.map(c => c.name), ["name"])
        assert.throws(() => resolveQueryTable({ ...stored, fields: ["name", "name"] }, tables, engine))
        assert.throws(() => resolveQueryTable({ ...stored, api: { revision: "a".repeat(64) } }, tables, engine))
        assert.throws(() => resolveQueryTable(base, tables, engine))
    }
    assert.throws(() => resolveQueryTable(stored, tables, "sqlite"))
    assert.ok(!querySchema.safeParse({ ...base, sql: "SELECT name FROM users", groupBy: ["name"] }).success)
})

test("component periods require an authorized temporal source field across API, file and database tables", () => {
    const temporal = [{ name: "created", type: "DATETIME" }, { name: "day", type: "DATE" }]
    const columns = [{ name: "name", type: "TEXT" }, ...temporal]
    const access = testAccess([{ name: q.table, columns }])
    for (const engine of ["rest", "graphql", "sqlite", "file"] as const) {
        const api = engine === "rest" || engine === "graphql"
        const tables = [{ name: q.table, columns: [...columns, { name: "secret", type: "DATETIME" }],
            ...(api && { api: { revision, automatic: false, pagination: "none" as const, total: false, inputs: [], sort: [] } }) }]
        const sources = new Map([[id, { engine, tables, access, primaryKeyTables: tables }]])
        if (api) {
            const axis = (field: string) => resolveQueryTable(querySchema.parse({
                ...q, fields: ["bucket"], timeAxis: { field, as: "bucket" },
                sql: `SELECT DATE(${field}) AS bucket FROM users GROUP BY bucket`,
            }), tables, engine, [], "", access)
            for (const { name } of temporal) assert.equal(axis(name).table.columns[0]?.name, "bucket")
            for (const field of ["name", "secret", "missing"]) assert.throws(() => axis(field))
        }
        const document = (field: string) => workspaceDocumentSchema.parse({
            version: 3, title: "目录", queries: [{ ...q, api: api ? q.api : undefined }],
            components: [{ id: "card", queryId: q.id, type: "count", title: "人数",
                period: { field, range: { type: "rolling", unit: "day", count: 7 } } }],
        })
        for (const { name } of temporal) {
            const doc = document(name)
            validateWorkspaceBindings(doc, sources)
            assert.ok(planningCapabilities(doc.components, doc).card?.includes("period"))
        }
        for (const field of ["name", "secret", "missing"]) {
            assert.throws(() => validateWorkspaceBindings(document(field), sources))
        }
    }
})

test("API inspection requires a private read-only table on the same operation and revision", () => {
    const owner = { id: "count", type: "count", title: "人数", queryId: q.id }
    const detail = { id: "list", type: "table", queryId: "rows", title: "名单",
        subview: { ownerId: owner.id, event: "inspect", mode: "dialog", title: "明细" } }
    const valid = (query = {}, component = {}) => workspaceDocumentSchema.safeParse({
        version: 3, title: "用户", queries: [q, { ...q, id: detail.queryId, ...query }],
        components: [owner, { ...detail, ...component }],
    }).success
    assert.ok(valid())
    for (const patch of [{ api: undefined }, { api: { revision: "e".repeat(64) } }, { table: "other" },
        { datasourceId: randomUUID() }, { identity: "name" }, { timeAxis: { field: "name", as: "name" } }]) {
        assert.ok(!valid(patch))
    }
    assert.ok(!valid({}, { type: "count" }))
    assert.ok(!valid({}, { period: { field: "created", range: { type: "rolling", unit: "day", count: 7 } } }))
    assert.ok(!valid({}, { subview: { ...detail.subview, event: "point" } }))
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
    assert.ok(workspaceDocumentSchema.safeParse({ ...doc, version: 3 }).success)
    assert.ok(!workspaceDocumentSchema.safeParse({ ...doc, version: 1 }).success)
    assert.ok(!workspaceDocumentSchema.safeParse({ ...doc, version: 2 }).success)
    for (const extra of [{ sql: undefined }, { identity: "name" }, { distinct: true }, { api: { revision, url: "/" } },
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
