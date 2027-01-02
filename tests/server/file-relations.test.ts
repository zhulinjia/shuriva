import { readableField } from "../fixtures/native-query.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { createApplication } from "../../server/application.js"
import { ServiceError } from "../../server/errors.js"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { assertFileRelations, previewFileRelation } from "../../server/datasources/files/relations.js"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { assertClarification, assistantInput, turnOptions, unavailableExplanation, proposalDocument } from "../fixtures/assistant-input.js"
import { createFixture, tablePreview, WRITE_HEADERS } from "./fixture.js"

const relation = {
    id: randomUUID(), fromTable: "orders", toTable: "customers",
    mappings: [{ from: "code", to: "n" }], description: "订单的客户",
}
const orders = [
    [1, "001", 21], [2, "002", 9], [3, "1", 6], [4, null, 4],
]

function fill(db: Database.Database) {
    db.exec("CREATE TABLE orders (id INTEGER, code TEXT, amount INTEGER); CREATE TABLE customers (n TEXT, name TEXT)")
    const order = db.prepare("INSERT INTO orders VALUES (?,?,?)")
    for (const values of orders) order.run(...values)
    db.exec("INSERT INTO customers VALUES ('001','Ada'), ('002',NULL)")
}

test("file date keys match the same type while numeric keys still support integers and reals", () => {
    const db = new Database(":memory:")
    try {
        db.exec("CREATE TABLE orders (code DATE, n INTEGER); CREATE TABLE customers (n DATE, stamp DATETIME, x REAL)")
        db.exec("INSERT INTO orders VALUES ('2024-03-01', 1); INSERT INTO customers VALUES ('2024-03-01', '2024-03-01 00:00', 1)")
        const check = (from: string, to: string) => previewFileRelation(db, { ...relation, mappings: [{ from, to }] })
        assert.equal(check("code", "n").matchedRows, 1)
        assert.equal(check("n", "x").matchedRows, 1)
        assert.throws(() => check("code", "stamp"), /类型不一致/)
        assert.throws(() => check("n", "n"), /类型不一致/)
    } finally {
        db.close()
    }
})

test("file relations report composite key coverage, duplicates and missing targets without multiplying counts", () => {
    const db = new Database(":memory:")
    try {
        fill(db)
        db.exec("INSERT INTO customers VALUES ('001','different'), ('',NULL), (NULL,NULL)")
        assert.deepEqual(previewFileRelation(db, relation), {
            sourceRows: 4, matchedRows: 2, emptyRows: 1, unmatchedRows: 1,
            duplicateKeys: 1, emptyTargetKeys: 2, duplicateExamples: [["001"]],
        })
        assert.throws(() => assertFileRelations(db, [relation]), /1 组重复值、2 行空值/)
        db.exec("ALTER TABLE orders ADD COLUMN region TEXT DEFAULT 'east'; ALTER TABLE customers ADD COLUMN area TEXT DEFAULT 'east'")
        db.exec("UPDATE customers SET area='west' WHERE name='different'; DELETE FROM customers WHERE n IS NULL OR n=''")
        const composite = { ...relation, mappings: [...relation.mappings, { from: "region", to: "area" }] }
        assertFileRelations(db, [composite])
        const preview = previewFileRelation(db, composite)
        assert.equal(preview.matchedRows, 2)
        assert.equal(preview.duplicateKeys, 0)
        assert.throws(() => previewFileRelation(db, { ...relation, toTable: "sqlite_schema" }), /关联表不存在/)
        assert.throws(() => previewFileRelation(db, { ...relation, mappings: [{ from: "id", to: "n" }] }), /类型不一致/)
        assert.throws(() => previewFileRelation(db, { ...relation, mappings: [{ from: "code", to: "missing" }] }), /字段不存在/)
    } finally {
        db.close()
    }
})

test("only confirmed same-source file relationships execute and remain valid across save, filters, sort and count", async (t) => {
    const { storage, app, login } = await createFixture(t)
    const id = randomUUID()
    const otherId = randomUUID()
    for (const sourceId of [id, otherId]) {
        const path = fileDatasourcePath(storage, sourceId)
        mkdirSync(dirname(path), { recursive: true })
        const snapshot = new Database(path)
        snapshot.pragma("user_version = 1")
        fill(snapshot)
        snapshot.close()
        storage.db.prepare("INSERT INTO datasources(id,name,engine,encrypted_config,created_at) VALUES (?,?,'file',?,?)")
            .run(sourceId, "文件", storage.seal({}), new Date().toISOString())
    }
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const previewEndpoint = `/api/datasources/${id}/file-relations/preview`
    const { fromTable, toTable, mappings } = relation
    const preview = { method: "POST", url: previewEndpoint, payload: { fromTable, toTable, mappings } } as const
    assert.equal((await app.inject({ ...preview, headers: WRITE_HEADERS })).statusCode, 401)
    assert.equal((await app.inject({ ...preview, headers: { ...headers, origin: "https://invalid.example" } })).statusCode, 403)
    assert.equal((await app.inject({ ...preview, headers })).statusCode, 403)
    const saveRelations = (preferences: DatasourcePreferences, expectedFileRevision: number) => app.inject({
        method: "PUT", url: `/api/datasources/${id}/metadata`, headers, payload: { ...preferences, expectedFileRevision },
    })
    const access = (keys: string[], target: string[]) => ({ version: 3 as const, tables: [
        { name: "orders", columns: keys.map(readableField) }, { name: "customers", columns: target.map(readableField) },
    ] })
    const granted = await saveRelations({ ...emptyDatasourcePreferences(), access: access(["id","code","amount"], ["n","name"]) }, 1)
    assert.equal(granted.statusCode, 200, granted.body)
    assert.equal((await app.inject({ ...preview, headers })).json().matchedRows, 2)
    const saved = await saveRelations({ ...granted.json(), relations: [relation] }, 1)
    assert.equal(saved.statusCode, 200, saved.body)
    const name = "customer"
    const sql = "SELECT o.id, o.amount, c.name AS customer FROM orders o LEFT JOIN customers c ON o.code = c.n"
    const query = querySchema.parse({
        id: "orders", datasourceId: id, table: "orders", fields: ["id", "amount", name],
        operation: queryOperation, sql: sql + " ORDER BY o.id",
    })
    const previewWorkspace = (payload: object) => app.inject({ method: "POST", url: "/api/workspaces/preview", headers, payload })
    const run = (input: typeof query) => previewWorkspace(tablePreview(input))
    const read = await run(query)
    assert.equal(read.statusCode, 200, read.body)
    const rows = read.json().rows
    assert.deepEqual(rows.map((row: Record<string, unknown>) => row[name]), ["Ada", null, null, null])
    assert.equal(rows.reduce((sum: number, row: {amount: number}) => sum + row.amount, 0), 40)
    assert.deepEqual((await run({ ...query, sql: sql + " WHERE c.name = :wanted", parameters: { wanted: "Ada" } })).json().rows, [rows[0]])
    assert.deepEqual((await run({ ...query, sql: sql + " ORDER BY customer DESC", limit: 1 })).json().rows, [rows[0]])
    const document = workspaceDocumentSchema.parse({ version: 3, title: "Files", description: "", queries: [query], components: [
        { id: "table", type: "table", title: "订单", queryId: query.id }, { id: "count", type: "count", title: "总数", queryId: query.id },
    ] })
    const workspace = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    assert.equal(workspace.statusCode, 201, workspace.body)
    assert.deepEqual((await previewWorkspace({ document, componentId: "count" })).json().rows, [{count: 4}])
    assert.ok((await run({ ...query, datasourceId: otherId })).statusCode >= 400)
    assert.ok((await run({ ...query, sql: sql.replace("o.code", "o.id") })).statusCode >= 400)
    const collision = { ...query, sql: sql.replace("AS customer", "AS id"), fields: ["id", "amount", "id"] }
    assert.ok((await run(collision)).statusCode >= 400)

    const schema = (await app.inject({ method: "GET", url: `/api/datasources/${id}/schema`, headers })).json()
    const columns = (keys: string[], target: string[]) => {
        const prefs = { ...saved.json(), access: access(keys, target) }
        const visible = buildAiMetadata(schema, prefs, "file", id)
        return new Map([[id, { engine: "file" as const, ...visible, primaryKeyTables: [] }]])
    }
    validateWorkspaceBindings(document, columns(["id", "code", "amount"], ["n", "name"]))
    assert.throws(() => validateWorkspaceBindings(document, columns(["id", "amount"], ["n", "name"])))
    assert.throws(() => validateWorkspaceBindings(document, columns(["id", "code", "amount"], ["name"])))
    assert.throws(() => validateWorkspaceBindings(document, columns(["id", "code", "amount"], ["n"])))
    const { sources } = createApplication(storage)
    // A guessed column is allowed only in the model's own rejected SQL.
    const deniedQuery = { id: query.id, datasourceId: id, sql: query.sql }
    let corrections = 0
    const restricted = new WorkspaceAssistant({
        getPublic: (key) => sources.getPublic(key),
        isScopeCurrent: (...args) => sources.isScopeCurrent(...args),
        async describe(key, signal) {
            const snapshot = await sources.describe(key, signal)
            snapshot.preferences.access = access(["code"], ["n", "name"])
            return snapshot
        },
    }, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") {
                assert.doesNotMatch(JSON.stringify(context), /amount|Ada/)
                return unavailableExplanation(context, options)
            }
            const { submitted, ...visible } = JSON.parse(JSON.stringify(context)) as Record<string, unknown>
            const { results } = context as { results: unknown[] }
            if (submitted !== undefined) {
                assert.equal(results.length, 3)
                assert.ok(visible.validation)
                assert.deepEqual(submitted, { mode: "create", candidate: { queries: [deniedQuery] } })
                corrections++
            }
            assert.doesNotMatch(JSON.stringify(visible), /amount|Ada/)
            if (results.length < 2) return { kind: "call", tool: "describe_dataset",
                args: { sourceId: id, tableName: results.length ? "customers" : "orders" } }
            if (results.length === 2) return { kind: "call", tool: "list_workspace_capabilities", args: { category: "component" } }
            assert.equal(results.length, 3)
            return { kind: "call", tool: "propose_workspace", args: { create: proposalDocument({ ...document, queries: [deniedQuery] }) } }
        },
    }))
    const blocked = assertClarification(await restricted.turn(assistantInput({ datasourceIds: [id], instruction: "展示客户名称" }), turnOptions))
    assert.doesNotMatch(JSON.stringify([blocked.text, blocked.options]), /amount|Ada/)
    assert.ok(corrections > 0)

    const generate = async (changeSnapshot: boolean) => {
        const steps = [
            { kind: "call", tool: "describe_dataset", args: { sourceId: id, tableName: "orders" } },
            { kind: "call", tool: "describe_dataset", args: { sourceId: id, tableName: "customers" } },
            { kind: "call", tool: "list_workspace_capabilities", args: { category: "component" } },
            { kind: "call", tool: "propose_workspace", args: { create: proposalDocument({ ...document, queries: [{ id: query.id, datasourceId: id, sql: query.sql }] }) } },
        ]
        let calls = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            request: async (context) => {
                const serialized = JSON.stringify(context)
                assert.equal(serialized.includes(relation.id), calls > 0)
                assert.ok(!serialized.includes("Ada"))
                if (changeSnapshot && calls === 1) {
                    const db = new Database(fileDatasourcePath(storage, id))
                    db.pragma("user_version = 2")
                    db.close()
                }
                return steps[calls++]
            },
        }))
        try {
            return await assistant.turn(assistantInput({ datasourceIds: [id], instruction: "订单表显示客户名称" }), turnOptions)
        } finally {
            assert.equal(calls, changeSnapshot ? 2 : steps.length)
        }
    }
    assert.deepEqual(await generate(false), [{ kind: "draft", mode: "create", document }])
    await assert.rejects(generate(true), (error) => error instanceof ServiceError && error.reason === "ai_source_scope_changed")
    assert.equal((await saveRelations({ ...saved.json(), relations: [] }, 2)).statusCode, 200)
    const invalidRelation = await run(query)
    assert.equal(invalidRelation.statusCode, 400)
    assert.ok(invalidRelation.json().code)
    assert.ok((await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: { ...document, version: 1, components: [document.components[0]] } })).statusCode >= 400)
})

test("relation previews treat whitespace-only business identifiers as empty but preserve significant zeroes", () => {
    const db = new Database(":memory:")
    try {
        db.exec("CREATE TABLE requests(code TEXT); CREATE TABLE customers(code TEXT)")
        for (const table of ["requests", "customers"]) {
            const insert = db.prepare(`INSERT INTO ${table} VALUES (?)`)
            for (const code of ["\t", "\r\n", "\u00a0", "\u2003", " ", "001"]) insert.run(code)
        }
        const relation = { fromTable: "requests", toTable: "customers", mappings: [{ from: "code", to: "code" }] }
        const result = previewFileRelation(db, relation)
        assert.equal(result.emptyRows, 5)
        assert.equal(result.emptyTargetKeys, 5)
        assert.equal(result.matchedRows, 1)
        assert.throws(() => assertFileRelations(db, [relation]))
    } finally {
        db.close()
    }
})
