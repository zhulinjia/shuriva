import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { DatasourceService } from "../../server/datasources/service.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { SOURCE_IMPACT_PAGE_SIZE, sourceImpactSchema, sourceRepairResultSchema } from "../../shared/schemas/source-repair.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { apiFixture } from "../fixtures/api-origin.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("active", ["private-row", "other-row"])
    const id = await createSource(cookie, "first", path)
    const other = await createSource(cookie, "second", createSqliteFile("active", ["second-private"]))
    function change(sql: string) {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    const template = documentFor(id)
    const document = workspaceDocumentSchema.parse({
        ...template,
        queries: [
            { ...template.queries[0], orderBy: { field: "name", direction: "asc" },
                filters: [{ field: "name", operator: "eq", value: "private-row" }] },
            { ...template.queries[0], id: "unrelated", datasourceId: other },
        ],
        components: [
            { ...template.components[0], columns: [{ field: "name", label: "name" }],
                controls: [{ id: "search", field: "name", operator: "eq", valueType: "text", label: "name" }] },
            { ...template.components[0], id: "other", queryId: "unrelated" },
        ],
    })
    const store = new WorkspaceStore(storage)
    const saved = store.create(document)
    const root = "/api/datasources/" + id
    const mappings = [{ table: "records", from: "name", to: "displayName" }]
    const input = { workspaceId: saved.id, revision: saved.revision, mappings }
    const get = (query = "") => app.inject({ url: root + "/impact" + query, headers })
    const repair = (changes: object = {}, session = cookie) => app.inject({
        method: "POST", url: root + "/repair", headers: { ...headers, cookie: session }, payload: { ...input, ...changes },
    })
    const rename = () => change("ALTER TABLE records RENAME COLUMN name TO displayName")
    const preview = async () => {
        const response = await repair()
        assert.equal(response.statusCode, 200, response.body)
        assert.doesNotMatch(response.body, /private-row|second-private|SELECT|unrelated/)
        const result = sourceRepairResultSchema.parse(response.json())
        assert.equal(result.revision, saved.revision)
        assert.ok(result.confirm)
        assert.deepEqual(result.changes, [{ ...mappings[0], componentId: "table", title: "Records" }])
        return result.confirm
    }
    return { app, storage, store, document, saved, root, headers, rename, change, get, repair, preview, mappings, path, id, other, login }
}

test("source impact lists active dependencies once per page and does not expose document or SQL values", async t => {
    const { app, store, document, saved, root, get, id, other } = await setup(t)
    assert.equal((await app.inject({ url: root + "/impact" })).statusCode, 401)
    assert.equal((await get("?cursor=-1")).statusCode, 400)
    assert.equal((await get("?cursor=1&filter=unused")).statusCode, 400)
    const trash = store.create(document)
    store.write(() => store.manage(trash.id, { action: "trash", revision: 1, organizationRevision: 0 }))
    store.create(workspaceDocumentSchema.parse(documentFor(other)))
    const expected = [saved.id]
    for (let i = 0; i < SOURCE_IMPACT_PAGE_SIZE; i++) expected.push(store.create(document).id)
    const raw = documentFor(id)
    const sql = store.create(workspaceDocumentSchema.parse({
        ...raw, queries: [{ ...raw.queries[0], sql: "SELECT id, name, status FROM records WHERE status='private-sql'" }],
    }))
    expected.push(sql.id)
    const first = await get()
    assert.equal(first.statusCode, 200, first.body)
    assert.equal(first.headers["cache-control"], "no-store")
    const page = sourceImpactSchema.parse(first.json())
    assert.equal(page.items.length, SOURCE_IMPACT_PAGE_SIZE)
    assert.ok(page.nextCursor)
    const next = await get("?cursor=" + page.nextCursor)
    assert.doesNotMatch(first.body + next.body, /private-row|private-sql|second-private|SELECT|unrelated/)
    const last = sourceImpactSchema.parse(next.json())
    assert.equal(last.nextCursor, undefined)
    const rows = [...page.items, ...last.items]
    assert.deepEqual(rows.map(item => item.workspaceId), expected)
    assert.ok(rows.slice(0, -1).every(item => !item.issues.length))
})

test("a stale column policy allows impact inventory only, without candidates or automatic repair", async t => {
    const { rename, get, repair, id, storage, store, saved, document } = await setup(t)
    const metadata = new MetadataStore(storage)
    metadata.save(id, { ...metadata.read(id), access: { tables: [{ name: "records", columns: [{ name: "name", export: false }] }] } })
    rename()
    const report = await get()
    assert.equal(report.statusCode, 200)
    const [item] = sourceImpactSchema.parse(report.json()).items
    assert.equal(item?.workspaceId, saved.id)
    assert.equal(item.issues[0]?.field, "name")
    assert.match(item.issues[0]!.reason, /权限/)
    assert.doesNotMatch(report.body, /private-row|displayName|choices|unrelated/)
    assert.equal((await repair()).statusCode, 403)
    assert.deepEqual(store.requireWorkspace(saved.id).document, document)
})

test("repair requires explicit confirmation, preserves other source and literal values, writes normal history once", async t => {
    const { app, headers, rename, get, preview, saved, store, repair, document, path } = await setup(t)
    rename()
    const report = await get()
    const { items } = sourceImpactSchema.parse(report.json())
    assert.equal(items[0]?.issues[0]?.field, "name")
    assert.ok(items[0]?.issues[0]?.choices?.includes("displayName"))
    const confirm = await preview()
    assert.deepEqual(store.requireWorkspace(saved.id).document, document)
    const simultaneous = await Promise.all([repair({ confirm }), repair({ confirm })])
    assert.deepEqual(simultaneous.map(r => r.statusCode).sort(), [200, 409])
    const result = sourceRepairResultSchema.parse(simultaneous.find(r => r.statusCode === 200)!.json())
    assert.equal(result.confirm, undefined)
    assert.equal(result.revision, 2)
    const updated = store.requireWorkspace(saved.id)
    assert.deepEqual(updated.document.queries[1], document.queries[1])
    assert.deepEqual(updated.document.components[1], document.components[1])
    const query = updated.document.queries[0]!
    assert.deepEqual(query.fields, ["id", "displayName", "status"])
    assert.deepEqual(query.filters, [{ field: "displayName", operator: "eq", value: "private-row" }])
    assert.equal(query.orderBy?.field, "displayName")
    const component = updated.document.components[0]!
    assert.ok(component.type === "table")
    assert.deepEqual(component.columns, [{ field: "displayName", label: "name" }])
    assert.equal(component.controls?.[0]?.field, "displayName")
    assert.deepEqual(store.history.snapshots(saved.id).map(s => s.document), [document])
    const read = await app.inject({ method: "POST", url: "/api/workspaces/" + saved.id + "/query", headers,
        payload: { componentId: "table", revision: updated.revision } })
    assert.deepEqual(read.json().rows, [{ id: 1, displayName: "private-row", status: "active" }])
    const db = new Database(path, { readonly: true })
    try { assert.deepEqual(db.prepare("SELECT displayName FROM records ORDER BY id").pluck().all(), ["private-row", "other-row"]) }
    finally { db.close() }
})

test("repair ticket rejects stale catalog, stale permission, changed session, mappings and expired approvals", async t => {
    const { login, store, saved, storage, id, other, preview, repair, rename, change, mappings, get } = await setup(t)
    rename()
    change("ALTER TABLE records ADD COLUMN alternate TEXT")
    const confirm = await preview()
    assert.equal((await repair({ confirm }, await login())).statusCode, 409)
    assert.equal((await repair({ confirm, mappings: [{ ...mappings[0], to: "alternate" }] })).statusCode, 409)
    const unrelated = store.create(workspaceDocumentSchema.parse(documentFor(other)))
    assert.equal((await repair({ workspaceId: unrelated.id })).statusCode, 403)
    assert.equal((await repair({ mappings: [...mappings, ...mappings] })).statusCode, 400)
    assert.equal((await repair({ mappings: [{ ...mappings[0], to: "status" }] })).statusCode, 400)
    const now = Date.now()
    const clock = t.mock.method(Date, "now", () => now + 121_000)
    try { assert.equal((await repair({ confirm })).statusCode, 409) } finally { clock.mock.restore() }
    change("ALTER TABLE records ADD COLUMN new_field INTEGER")
    assert.equal((await repair({ confirm })).statusCode, 409)
    const next = await preview()
    const metadata = new MetadataStore(storage)
    metadata.save(id, { ...metadata.read(id), access: { tables: [{ name: "records", columns: [{ name: "displayName", ai: false }] }] } })
    assert.equal((await repair({ confirm: next })).statusCode, 409)
    assert.equal((await repair()).statusCode, 400)
    assert.doesNotMatch((await get()).body, /displayName/)
    assert.deepEqual(store.requireWorkspace(saved.id), saved)
})

test("schema changes during the final workspace validation abort the commit", async t => {
    const { saved, store, rename, preview, repair, change, id } = await setup(t)
    rename()
    const confirm = await preview()
    const describe = DatasourceService.prototype.describe
    let reads = 0
    t.mock.method(DatasourceService.prototype, "describe", function(this: DatasourceService, source: string, signal?: AbortSignal) {
        if (source === id && ++reads === 2) change("ALTER TABLE records ADD COLUMN concurrent TEXT")
        return describe.call(this, source, signal)
    })
    assert.equal((await repair({ confirm })).statusCode, 409)
    assert.equal(reads, 2)
    assert.deepEqual(store.requireWorkspace(saved.id), saved)
    assert.deepEqual(store.history.snapshots(saved.id), [])
})

test("API impact reads the declared binding locally and never offers a database field rewrite", async t => {
    const { app, headers, save, storage, calls } = await apiFixture(t, () => ({ items: [] }))
    const { id, revisions } = await save()
    const document = documentFor(id)
    const saved = new WorkspaceStore(storage).create(workspaceDocumentSchema.parse({
        ...document, queries: [{ ...document.queries[0], table: "directory", fields: ["name"], api: { revision: revisions.directory } }],
    }))
    const root = "/api/datasources/" + id
    const impact = await app.inject({ url: root + "/impact", headers })
    assert.equal(impact.statusCode, 200, impact.body)
    assert.deepEqual(impact.json().items, [{ workspaceId: saved.id, revision: 1, title: saved.document.title, issues: [] }])
    const repair = await app.inject({
        method: "POST", url: root + "/repair", headers,
        payload: { workspaceId: saved.id, revision: 1, mappings: [{ table: "directory", from: "name", to: "alias" }] },
    })
    assert.equal(repair.statusCode, 400)
    assert.doesNotMatch(impact.body + repair.body, /127\.0\.0\.1|profile|endpoint|[a-f0-9]{64}/)
    assert.deepEqual(calls, [])
})
