import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { SOURCE_IMPACT_PAGE_SIZE, sourceImpactSchema } from "../../shared/schemas/source-repair.js"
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
            { ...template.queries[0], sql: "SELECT id, name, status FROM records WHERE name = :name ORDER BY name",
                parameters: { name: "private-row" } },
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
    return { app, storage, store, document, saved, root, headers, rename, change, get, repair, mappings, path, id, other, login }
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
    metadata.save(id, { ...metadata.read(id), access: { version: 3, tables: [{ name: "records", columns: [readableField("name")] }] } })
    rename()
    const report = await get()
    assert.equal(report.statusCode, 200)
    const [item] = sourceImpactSchema.parse(report.json()).items
    assert.equal(item?.workspaceId, saved.id)
    // The stale policy can identify the saved field, never its replacement.
    assert.deepEqual(item.issues.map(issue => issue.field), ["name"])
    assert.match(item.issues[0]!.reason, /权限/)
    assert.doesNotMatch(report.body, /private-row|displayName|choices|unrelated/)
    assert.equal((await repair()).statusCode, 403)
    assert.deepEqual(store.requireWorkspace(saved.id).document, document)
})

test("native SQL dependencies are reported without automatic rewriting or unapproved field substitution", async t => {
    const { rename, get, repair, id, storage, store, saved, document } = await setup(t)
    rename()
    const metadata = new MetadataStore(storage)
    const preferences = metadata.read(id)
    const columns = ["id", "displayName", "status"].map(readableField)
    metadata.save(id, { ...preferences, access: { version: 3, tables: [{ name: "records", columns }] } })
    const report = await get()
    assert.equal(report.statusCode, 200, report.body)
    const [item] = sourceImpactSchema.parse(report.json()).items
    assert.ok(item?.issues.length)
    assert.doesNotMatch(report.body, /private-row|choices|SELECT|unrelated/)
    const result = await repair()
    assert.ok([400, 403].includes(result.statusCode), result.body)
    assert.deepEqual(store.requireWorkspace(saved.id).document, document)
})

test("API impact reads the declared binding locally and never offers a database field rewrite", async t => {
    const { app, headers, save, storage, calls } = await apiFixture(t, () => ({ items: [] }))
    const { id, revisions } = await save()
    const document = documentFor(id)
    const saved = new WorkspaceStore(storage).create(workspaceDocumentSchema.parse({
        ...document, queries: [{ ...document.queries[0], sql: "SELECT name FROM directory", identity: undefined, table: "directory", fields: ["name"], api: { revision: revisions.directory } }],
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
