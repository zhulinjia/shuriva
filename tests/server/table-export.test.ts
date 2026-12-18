import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { parse } from "csv-parse/sync"
import { unzipSync } from "fflate"
import { createApplication } from "../../server/application.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { tableExportOptionsSchema } from "../../shared/schemas/table-export.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext, records = ["first", "second", "third", "fourth"]) {
    const { app, storage, createSource, login, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("active", records)
    const source = await createSource(cookie, "records", path)
    const metadata = new MetadataStore(storage)
    const store = new WorkspaceStore(storage)
    const template = documentFor(source)
    const document = workspaceDocumentSchema.parse({
        ...template, components: [
            { ...template.components[0], columns: [{ field: "name", label: "姓名" }] },
            { type: "count", id: "count", queryId: "records", title: "计数" },
        ],
    })
    const saved = store.create(document)
    const base = { componentId: "table", revision: saved.revision }
    const post = (payload: object, route = "export", session = cookie, id = saved.id) => app.inject({
        method: "POST", url: "/api/workspaces/" + id + "/" + route, headers: { ...WRITE_HEADERS, cookie: session }, payload,
    })
    const options = async (input: object = base, id = saved.id) => {
        const response = await post(input, "export-options", cookie, id)
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        return tableExportOptionsSchema.parse(response.json())
    }
    const access = (policy: SourceAccess) => metadata.save(source, { ...metadata.read(source), access: policy })
    const modify = (sql: string) => {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    return { app, source, saved, base, post, login, options, modify, access, store, storage }
}

test("CSV and XLSX reread a saved page with its filters, sort, selected column order and original values", async t => {
    const { base, post, options, modify } = await setup(t, ["test-1", "other", "test-2", "test-3"])
    const query = { ...base, params: { offset: 1, table: {
        pageSize: 2, sorts: [{ field: "id", direction: "desc" }], search: { fields: ["name"], value: "test" },
    } } }
    const { token, fields, limit } = await options(query)
    assert.deepEqual(fields, ["id", "name", "status"])
    assert.equal(limit, 5000)
    const input = { ...query, token, fields: ["name", "id"], format: "csv", scope: "page" }
    const page = await post(input)
    assert.equal(page.statusCode, 200, page.body)
    assert.equal(page.headers["cache-control"], "no-store")
    assert.match(String(page.headers["content-type"]), /text\/csv/)
    assert.deepEqual(parse(page.body, { bom: true }), [["姓名", "id"], ["test-2", "3"], ["test-1", "1"]])
    const all = await post({ ...input, scope: "all" })
    assert.deepEqual(parse(all.body, { bom: true }), [["姓名", "id"], ["test-3", "4"], ["test-2", "3"], ["test-1", "1"]])
    const selection = { ...input, scope: "selected", format: "xlsx", selected: [{ index: 1, values: ["test-1", 1] }] }
    const selected = await post(selection)
    assert.equal(selected.statusCode, 200)
    assert.match(String(selected.headers["content-disposition"]), /attachment.*xlsx/)
    const sheet = Buffer.from(unzipSync(selected.rawPayload)["xl/worksheets/sheet1.xml"]!).toString()
    assert.match(sheet, /test-1/)
    assert.doesNotMatch(sheet, /test-2|test-3|active/)
    assert.equal((await post({ ...selection, selected: [...selection.selected, ...selection.selected] })).statusCode, 400)
    assert.equal((await post({ ...selection, selected: [{ index: 2, values: ["test-1", 1] }] })).statusCode, 409)
    modify("UPDATE records SET name='test-new' WHERE id=1")
    assert.equal((await post(selection)).statusCode, 409)
})

test("export tickets bind the current session, exact parameters, metadata, schema and saved revision", async t => {
    const { base, options, post, login, access, modify, store, saved } = await setup(t)
    assert.equal((await post({ ...base, document: saved.document }, "export-options")).statusCode, 400)
    assert.equal((await post({ ...base, componentId: "count" }, "export-options")).statusCode, 403)
    const input = { ...base, token: (await options()).token, fields: ["id"], scope: "page", format: "csv" }
    assert.equal((await post(input, "export", await login())).statusCode, 409)
    assert.equal((await post({ ...input, params: { offset: 1 } })).statusCode, 409)
    assert.equal((await post({ ...input, fields: ["id", "id"] })).statusCode, 400)
    assert.equal((await post({ ...input, fields: ["missing"] })).statusCode, 403)
    const now = Date.now()
    const clock = t.mock.method(Date, "now", () => now + 121_000)
    try { assert.equal((await post(input)).statusCode, 409) } finally { clock.mock.restore() }
    modify("ALTER TABLE records ADD COLUMN extra TEXT")
    assert.equal((await post(input)).statusCode, 409)
    const fresh = { ...input, token: (await options()).token }
    access({ tables: [{ name: "records", columns: [{ name: "name", export: false }] }] })
    assert.equal((await post(fresh)).statusCode, 409)
    store.write(() => store.manage(saved.id, { revision: 1, organizationRevision: 0, action: "trash" }))
    assert.equal((await post(input)).statusCode, 404)
})

test("row policy, masks, field vetoes and table vetoes apply even to aliases and aggregate outputs", async t => {
    const { base, source, options, post, access, modify, store } = await setup(t)
    modify("UPDATE records SET status='excluded' WHERE id<>3")
    access({ tables: [{ name: "records", row: { field: "status", value: "active" },
        columns: [{ name: "name", mask: "partial" }, { name: "status", export: false }] }] })
    const { token, fields } = await options()
    assert.deepEqual(fields, ["id"])
    const input = { ...base, token, fields, format: "csv", scope: "all" }
    assert.deepEqual(parse((await post(input)).body, { bom: true }), [["id"], ["3"]])
    for (const name of ["name", "status"]) assert.equal((await post({ ...input, fields: [name] })).statusCode, 403)
    access({ tables: [{ name: "records", columns: [{ name: "id", export: false }] }] })
    const blank = documentFor(source)
    const saveQuery = (query: object) => store.create(workspaceDocumentSchema.parse({
        ...blank, queries: [{ ...blank.queries[0], ...query }],
    })).id
    const aggregate = saveQuery({ fields: ["status", "total"], aggregates: [{ fn: "count", field: "id", as: "total" }], groupBy: ["status"] })
    assert.deepEqual((await options(base, aggregate)).fields, ["status"])
    const sql = saveQuery({ fields: ["number"], sql: "SELECT id AS number FROM records" })
    assert.equal((await post(base, "export-options", undefined, sql)).statusCode, 403)
    access({ tables: [{ name: "records", export: false }] })
    assert.equal((await post(base, "export-options")).statusCode, 403)
    access({ tables: [], exportDefault: false })
    assert.equal((await post(base, "export-options")).statusCode, 403)
})

test("all rows come from one statement even if records swap positions across the former page boundary", async t => {
    const { base, post, options, modify } = await setup(t, [])
    modify(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<214)
        INSERT INTO records(name, status) SELECT printf('%03d', n), 'active' FROM ids`)
    const query = { ...base, params: { offset: 3, table: { pageSize: 2, sorts: [{ field: "name", direction: "asc" }] } } }
    const input = { ...query, token: (await options(query)).token, fields: ["id"], scope: "all", format: "csv" }
    const run = DatasourceService.prototype.execute
    const intercept = t.mock.method(DatasourceService.prototype, "execute", async function (this: DatasourceService, ...args: Parameters<typeof run>) {
        const rows = await run.apply(this, args)
        // Row 201 is unchanged. A second OFFSET read would repeat id 1 and lose id 214.
        modify("UPDATE records SET name=CASE id WHEN 1 THEN '214' ELSE '001' END WHERE id IN (1,214)")
        return rows
    })
    const result = await post(input)
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(parse(result.body, { bom: true }), [["id"], ...Array.from({ length: 214 }, (_, i) => [String(i + 1)])])
    assert.equal(intercept.mock.callCount(), 1)
})

test("only a full export has a larger read budget and the file remains capped at 8 MiB", async t => {
    const { base, post, options, modify } = await setup(t, [])
    modify(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<200)
        INSERT INTO records(name, status) SELECT hex(zeroblob(6144)), 'active' FROM ids`)
    const query = { ...base, params: { table: { pageSize: 200 } } }
    const input = { ...query, token: (await options(query)).token, fields: ["name"], scope: "all", format: "csv" }
    assert.equal((await post(query, "query")).json().code, "query_result_too_large")
    assert.equal((await post({ ...input, scope: "page" })).json().code, "query_result_too_large")
    assert.equal((await post({ ...base, params: { allExportFields: ["name"] } }, "query")).statusCode, 400)
    const result = await post(input)
    assert.equal(result.statusCode, 200)
    const rows = parse(result.body, { bom: true }) as string[][]
    assert.equal(rows.length, 201)
    assert.ok(rows.slice(1).every(([text]) => text === "0".repeat(12 * 1024)))
    modify("UPDATE records SET name=hex(zeroblob(24576))")
    const largeFile = await post(input)
    assert.equal(largeFile.statusCode, 400)
    assert.match(largeFile.body, /8 MiB/)
    modify("UPDATE records SET name=hex(zeroblob(49152))")
    assert.equal((await post(input)).json().code, "query_result_too_large")
    assert.equal((await post({ ...input, fields: ["id"] })).statusCode, 200)
})

test("selected rows can echo a full page above 1 MiB only on the bounded download route", async t => {
    const name = "a".repeat(24 * 1024)
    const { base, post, options, modify } = await setup(t, Array.from({ length: 50 }, () => name))
    const query = { ...base, params: { table: { pageSize: 50 } } }
    const page = await post(query, "query")
    assert.equal(page.statusCode, 200)
    const { rows } = page.json<{ rows: { name: string }[] }>()
    const selected = rows.map((row, index) => ({ index, values: [row.name] }))
    const input = { ...query, token: (await options(query)).token, fields: ["name"], scope: "selected", format: "csv", selected }
    assert.equal((await post(input, "export-options")).statusCode, 413)
    assert.equal((await post({ ...input, selected: [...selected, ...selected, ...selected] })).statusCode, 413)
    const result = await post(input)
    assert.equal(result.statusCode, 200)
    assert.deepEqual(parse(result.body, { bom: true }), [["姓名"], ...Array.from({ length: 50 }, () => [name])])
    modify("UPDATE records SET name='changed' WHERE id=50")
    assert.equal((await post(input)).statusCode, 409)
})

test("file snapshots retain distinct tuples when only a repeating large field is exported", async t => {
    const { storage } = await createFixture(t)
    const app = createApplication(storage)
    try {
        const name = "x".repeat(12 * 1024)
        const lines = Array.from({ length: 205 }, (_, index) => `${index},${name}`)
        const content = Buffer.from(["id,name", ...lines].join("\n")).toString("base64")
        const source = await app.fileImports.create({
            name: "records", files: [{ name: "records.csv", content }],
            tables: [{ fileIndex: 0, sheet: "records", table: "records", mode: "add" }],
        })
        const blank = documentFor(source.id)
        const saved = await app.workspaces.create(workspaceDocumentSchema.parse({
            ...blank, queries: [{ ...blank.queries[0], fields: ["id", "name"], distinct: true }],
        }))
        const actor = { session: "snapshot", signal: new AbortController().signal, assertCurrent() {} }
        const query = { revision: saved.revision, componentId: "table" }
        const { token } = await app.tableExports.options(saved.id, query, actor)
        const bytes = await app.tableExports.download(saved.id, { ...query, token, fields: ["name"], format: "csv", scope: "all" }, actor)
        const rows = parse(bytes, { bom: true }) as string[][]
        assert.equal(rows.length, 206)
        assert.ok(rows.slice(1).every(row => row.length === 1 && row[0] === name))
    } finally { await app.close() }
})

test("a revocation during an all-rows read takes priority over disclosing an oversized result", async t => {
    const { base, post, options, access, modify } = await setup(t, [])
    modify(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<5001)
        INSERT INTO records(name, status) SELECT 'hidden-'||n, 'active' FROM ids`)
    const input = { ...base, token: (await options()).token, fields: ["name"], scope: "all", format: "csv" }
    const run = DatasourceService.prototype.execute
    const intercept = t.mock.method(DatasourceService.prototype, "execute", async function (this: DatasourceService, ...args: Parameters<typeof run>) {
        const rows = await run.apply(this, args)
        access({ tables: [], exportDefault: false })
        return rows
    })
    const result = await post(input)
    assert.equal(result.statusCode, 409)
    assert.doesNotMatch(result.body, /hidden-/)
    assert.equal(intercept.mock.callCount(), 1)
})

test("a cancelled operation cannot deliver bytes and releases its export slot", async t => {
    const { saved, storage, base } = await setup(t)
    const application = createApplication(storage)
    const controller = new AbortController()
    const actor = { signal: controller.signal, session: "only-this-session", assertCurrent() {} }
    try {
        const service = application.tableExports
        const { token } = await service.options(saved.id, base, actor)
        const input = { ...base, token, fields: ["name"], format: "csv" as const, scope: "page" as const }
        controller.abort()
        for (let n = 0; n < 3; n++) {
            await assert.rejects(service.download(saved.id, input, actor), { reason: "export_cancelled" })
        }
        const data = await service.download(saved.id, input, { ...actor, signal: new AbortController().signal })
        assert.match(data.toString(), /first/)
    } finally { await application.close() }
})

test("all rows start at the first match up to exactly 5000 and never silently truncate", async t => {
    const { base, post, options, modify } = await setup(t, [])
    modify(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<5000)
        INSERT INTO records(name, status) SELECT 'row-'||n, 'active' FROM ids`)
    const input = { ...base, token: (await options()).token, fields: ["id"], scope: "all", format: "csv" }
    const result = await post(input)
    assert.equal(result.statusCode, 200, result.statusCode === 200 ? undefined : result.body)
    const records = parse(result.body, { bom: true })
    assert.equal(records.length, 5001)
    assert.deepEqual(records.at(-1), ["5000"])
    modify("INSERT INTO records(name, status) VALUES ('extra', 'active')")
    const tooMany = await post(input)
    assert.equal(tooMany.statusCode, 400)
    assert.match(tooMany.body, /5000/)
})

test("a workflow export cannot bypass its existing operation-specific approval path", async t => {
    const fixture = await workflowFixture(t)
    const { app, post } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const response = await post("/api/workspaces/" + fixture.saved.id + "/export-options", { revision: 1, componentId: "list" })
    assert.equal(response.statusCode, 403)
})
