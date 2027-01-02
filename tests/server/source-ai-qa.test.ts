import { nativeQuery, testAccess, readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { describeStatement } from "../../server/ai/tools/propose-sql.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { validateWorkspaceBindings } from "../../server/workspaces/runtime-validation.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourcePreferences } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const forbidden = /private-|forbidden-|local-only|fingerprint|sampled|candidates|profile|distinctCount/
const signal = new AbortController().signal

async function setup(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("local-only", ["private-row", "private-second"])
    function change(sql: string) {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    change(`
        ALTER TABLE records ADD COLUMN tenant TEXT DEFAULT 'private-tenant';
        ALTER TABLE records ADD COLUMN amount INTEGER DEFAULT 500;
        ALTER TABLE records ADD COLUMN blocked TEXT;
        ALTER TABLE records ADD COLUMN ignored TEXT;
        CREATE TABLE internal (id INTEGER PRIMARY KEY);
    `)
    const sourceId = await createSource(cookie, "source", path)
    const target = { sourceId, tableName: "records" }
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const { tables, preferences } = await sources.describeCatalog(sourceId)
    let revision = preferences.revision
    async function save(settings: Partial<DatasourcePreferences>) {
        const result = await app.inject({
            method: "PUT", url: "/api/datasources/" + sourceId + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, access: testAccess(tables), ...settings },
        })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.json().revision, ++revision)
    }
    const prepare = () => prepareSources(sources, new Set([sourceId]), signal)
    async function tools() {
        const scope = await prepare()
        const sourceList = scope.toolSources()
        assert.doesNotMatch(JSON.stringify(sourceList), forbidden)
        return new WorkspaceTools({
            sources: sourceList, getDataset: (id, table) => scope.getDataset(id, table), signal,
            describeSql: (id, sql) => describeStatement(scope.bindings, id, sql),
        })
    }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload, headers })
    return { sourceId, target, save, tools, post, prepare }
}

test("field descriptions never rewrite typed conditions or grant capabilities", async t => {
    const { sourceId, save, prepare } = await setup(t)
    await save({ tables: [{ name: "records", description: "", columns: [
        { name: "status", description: "C 表示 finished 或 closed" },
    ] }] })
    const { bindings } = await prepare()
    function check(field: string, value: string | number, card = false) {
        const filters = [{ field, operator: "eq", value }]
        const doc = workspaceDocumentSchema.parse({
            version: 3, title: "检查", queries: [nativeQuery(sourceId, "SELECT id, status, amount FROM records" + (card ? "" : " WHERE " + field + " = :value"),
                "records", ["id", "status", "amount"], card ? {} : { parameters: { value } })],
            components: [{ type: "count", id: "c", title: "计数", queryId: "q", filters: card ? filters : [] }],
        })
        const result = checkDraft(doc, redactFilters(undefined), bindings, {})
        assert.ok("document" in result, JSON.stringify(result))
        assert.deepEqual(result.document, doc)
    }
    for (const card of [true, false]) {
        for (const value of ["closed", "finished", "status_unit", "Shanghai", "C"]) check("status", value, card)
        check("amount", 0, card)
    }
})

test("the tool directory and dataset details honor read grants when AI value access is disabled", async t => {
    const { target, save, tools } = await setup(t)
    const excluded = ["name", "blocked", "ignored", "amount", "tenant"]
    await save({
        tables: [{ name: "records", description: "", columns: [{ name: "status", description: "处理环节" },
            ...excluded.map(name => ({ name, description: "forbidden-note-" + name }))] }],
        access: { version: 3, tables: [
            { name: "records", columns: [
                readableField("id"), readableField("status"),
            ] },
        ] },
    })
    const ai = await tools()
    const details = ai.run("describe_dataset", target)
    assert.ok(details.ok)
    assert.match(JSON.stringify(details.data), /处理环节/)
    assert.doesNotMatch(JSON.stringify(details), forbidden)
    const search = ai.run("list_datasets", { sourceId: target.sourceId, search: "forbidden-" })
    assert.ok(search.ok)
    assert.deepEqual((search.data as { datasets: unknown[] }).datasets, [])
    const direct = await tools()
    assert.equal(direct.run("describe_dataset", { ...target, tableName: "internal" }).ok, false)
    assert.equal(direct.run("describe_dataset", { ...target, sourceId: randomUUID() }).ok, false)
})

test("disabling AI value access keeps authorized values available to a saved workspace until read access is revoked", async (t) => {
    const { sourceId, post, save } = await setup(t)
    const doc = workspaceDocumentSchema.parse(documentFor(sourceId))
    const saved = await post("/api/workspaces", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const read = () => post("/api/workspaces/" + id + "/query", { componentId: "table", revision })
    await save({ access: { version: 3, tables: [{ name: "records", columns: ["id", "name", "status"].map(readableField) }] } })
    const result = await read()
    assert.equal(result.statusCode, 200, result.body)
    assert.equal(result.json().defaultHidden, undefined)
    assert.match(result.body, /private-row/)
    await save({ access: { version: 3, tables: [] } })
    const denied = await read()
    assert.ok([400, 403, 409].includes(denied.statusCode), denied.body)
    assert.doesNotMatch(denied.body, /private-row/)
})

test("AI rejects restricted SQL, writes and draft filters before any database operation", async (t) => {
    const { sourceId, save, prepare, tools } = await setup(t)
    const writes = [
        "UPDATE records SET amount=10 WHERE id=1", "UPDATE records SET name='test' WHERE id=1",
        "UPDATE records SET status='done' WHERE name='old'", "INSERT INTO records(amount) VALUES (12)",
        "DELETE FROM records WHERE amount=1",
    ]
    const baseline = await tools()
    for (const sql of writes) assert.equal(baseline.run("propose_sql", { sourceId, sql, destination: "mutation" }).ok, true, sql)
    await save({ access: { version: 3, tables: [{ name: "records",
        columns: [readableField("id"), readableField("status")],
    }] } })
    const ai = await tools()
    const inspect = (sql: string) => ai.run("validate_query", { sourceId, sql })
    const propose = (sql: string) => ai.run("propose_sql", { sourceId, sql, destination: "mutation" })
    assert.equal(inspect("SELECT id FROM records").ok, true)
    assert.equal(inspect("SELECT name FROM records").ok, false)
    assert.equal(propose("UPDATE records SET status='done' WHERE id=1").ok, true)
    for (const sql of writes) {
        const rejected = propose(sql)
        assert.ok(!rejected.ok && rejected.code !== "budget_exhausted", sql)
        assert.doesNotMatch(JSON.stringify(rejected), forbidden)
    }
    const { bindings } = await prepare()
    const validate = (options: object) => {
        const base = documentFor(sourceId)
        const document = workspaceDocumentSchema.parse({ ...base, version: 3, queries: [{ ...base.queries[0], sql: "SELECT id FROM records", fields: ["id"], ...options }] })
        validateWorkspaceBindings(document, bindings)
    }
    validate({})
    validate({ sql: "SELECT id FROM records" })
    assert.throws(() => validate({ filters: [{ field: "status", operator: "eq", value: "test" }] }))
    assert.throws(() => validate({ sql: "SELECT id FROM records WHERE name='test'" }))
})
