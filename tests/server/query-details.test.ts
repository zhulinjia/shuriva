import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import type { TableAccess } from "../../shared/schemas/source-access.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryDetailsSchema } from "../../shared/schemas/workspace-results.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const endpoint = root + "/query-details"
const privateValues = /private-(?:row|state|tenant|search|literal|label)|7649102|7260000|\.sqlite\b/i
const table = { type: "table", id: "list", queryId: "list", title: "List" }
const filters = [{ field: "id", operator: "gte", value: 7260000 }]
const totals = [{ fn: "sum", field: "amount", as: "total" }]
const params = {
    offset: 1, controls: { state: "private-state" },
    table: {
        pageSize: 1, search: { fields: ["name"], value: "private-search" },
        sorts: [{ field: "id", direction: "desc" }],
        where: { join: "and", groups: [{ join: "and", rules: [{ field: "amount", operator: "gte", values: [5] }] }] },
    },
}

async function fixture(t: TestContext) {
    const { app, login, createSqliteFile, createSource, storage } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("active", [])
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN amount INTEGER;
            ALTER TABLE records ADD COLUMN owner TEXT;
            INSERT INTO records VALUES
                (7649101,'private-search-private-row-a','private-state',10,'private-tenant'),
                (7649102,'private-search-private-row-b','private-state',20,'private-tenant'),
                (7649103,'private-search-private-row-c','private-state',30,'other');
        `)
    } finally { db.close() }
    const datasourceId = await createSource(cookie, "Test", path)
    const headers = { ...WRITE_HEADERS, cookie }
    const post = (url: string, payload: object, extra = {}) => app.inject({
        method: "POST", url, payload, headers: { ...headers, ...extra },
    })
    const base = { datasourceId, table: "records", filters }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "private-label",
        queries: [
            { ...base, id: "list", fields: ["id", "name", "status", "amount"], limit: 3 },
            { ...base, id: "privateList", fields: ["id", "name", "status", "amount"], limit: 3 },
            { ...base, id: "amount", fields: ["total"], aggregates: totals },
            { ...base, id: "groups", fields: ["status", "total"], groupBy: ["status"], aggregates: totals },
        ],
        components: [
            { ...table, controls: [{ id: "state", field: "status", label: "Status", valueType: "text", operator: "eq" }] },
            { id: "count", type: "count", title: "Count", queryId: "list" },
            { ...table, id: "pointRows", queryId: "privateList", subview: { ownerId: "chart", event: "point", mode: "drawer", title: "Rows" } },
            { id: "detail", type: "detail", title: "Selected", queryId: "privateList", rowFrom: { componentId: "pointRows", keyField: "id" } },
            { id: "sum", type: "metric", title: "Total", queryId: "amount", field: "total" },
            { id: "chart", type: "chart", title: "Groups", queryId: "groups", chartType: "bar",
                xField: "status", yField: "total" },
        ],
    })
    const created = await post(root, document)
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const saved = { kind: "saved", id, revision }
    const draft = { kind: "draft", document, baseline: { id, revision } }
    const details = (payload: object, extra = {}) => post(endpoint, payload, extra)
    async function restrict(rule: Omit<TableAccess, "name">) {
        const url = "/api/datasources/" + datasourceId
        const { preferences } = (await app.inject({ url: url + "/schema", headers })).json<DatasourceSchema>()
        const result = await app.inject({ method: "PUT", url: url + "/metadata", headers, payload: {
            ...preferences, access: { tables: [{ name: "records", ...rule }] },
        } })
        assert.equal(result.statusCode, 200, result.body)
    }
    // Observe the real SQLite read. The details request must compile the same statement without executing it.
    const calls = t.mock.method(SourceAccess.prototype, "execute").mock
    async function compare(componentId: string, mode: "rows" | "page" | "total", runtime = {}, preview?: object) {
        const before = calls.callCount()
        const input = { componentId, params: runtime }
        const options = mode === "rows" ? {} : { "x-shuriva-page-info": mode === "page" ? "1" : "total" }
        const read = preview
            ? await post(root + "/preview", { ...preview, ...input }, options)
            : await post(root + "/" + id + "/query", { revision, ...input }, options)
        assert.equal(read.statusCode, 200, read.body)
        assert.equal(calls.callCount(), before + 1)
        const compiled = calls.calls[before]!.arguments[1]
        const response = await details({ ...(preview ? { kind: "draft", ...preview } : saved), ...input, mode })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(calls.callCount(), before + 1)
        assert.equal(response.headers["cache-control"], "no-store")
        assert.doesNotMatch(response.body, privateValues)
        const data = queryDetailsSchema.parse(response.json())
        assert.equal("rows" in data, false)
        assert.equal("transformRead" in data, false)
        assert.equal(data.engine, "sqlite")
        assert.equal(data.datasourceId, datasourceId)
        assert.equal(data.table, "records")
        assert.equal(data.mode, mode === "total" ? "tableTotal" : componentId === "count" ? "count" : "rows")
        assert.equal(data.sql, compiled.sql)
        assert.deepEqual(data.parameters, compiled.parameters.map(value => ({ type: value === null ? "null" : typeof value })))
        return { ...data, sql: compiled.sql, result: read.json() }
    }
    return { app, headers, post, store: new WorkspaceStore(storage), datasourceId, saved, draft, document, details, compare, restrict, calls }
}

test("query details use the displayed page, search, filters, ordering, grouping, row selection and total without another read", async t => {
    const { compare } = await fixture(t)
    const page = await compare("list", "page", params)
    assert.equal(page.result.rows[0].id, 7649102)
    assert.equal(page.result.hasMore, true)
    assert.deepEqual(page.page, { limit: 1, offset: 1, extraRow: true })
    assert.ok(page.features.includes("filters") && page.features.includes("sort"))
    assert.match(page.sql, /ORDER BY .*DESC.*LIMIT 2 OFFSET 1/i)
    const rows = await compare("list", "rows", params)
    assert.deepEqual(rows.page, { limit: 1, offset: 1, extraRow: false })
    assert.match(rows.sql, /LIMIT 1 OFFSET 1/i)
    const total = await compare("list", "total", params)
    assert.deepEqual(total.result, { total: 3 })
    assert.equal(total.page, undefined)
    assert.ok(!total.features.includes("sort"))
    assert.doesNotMatch(total.sql, /ORDER BY|LIMIT|OFFSET/i)
    assert.deepEqual((await compare("count", "rows")).result.rows, [{ count: 3 }])
    assert.deepEqual((await compare("sum", "rows")).result.rows, [{ total: 60 }])
    assert.match((await compare("chart", "page")).sql, /GROUP BY/i)
    const detail = await compare("detail", "rows", { rowKey: 7649102, link: { componentId: "chart", value: "private-state" } })
    assert.deepEqual(detail.result.rows.map((row: { id: number }) => row.id), [7649102])
    assert.ok(detail.features.includes("selection") && detail.features.includes("link"))
})

test("drafts use their own queries and SQL datasets expose compiled placeholders only", async t => {
    const { document, draft, compare, datasourceId, details, restrict, calls } = await fixture(t)
    await compare("list", "page", params, { document, baseline: draft.baseline })
    const sql = "SELECT id, name FROM records WHERE status = 'private-literal'"
    const dataset = workspaceDocumentSchema.parse({
        version: 2, title: "SQL", queries: [{ id: "list", table: "records", datasourceId, fields: ["id", "name"], sql }],
        components: [table],
    })
    const result = await compare("list", "rows", {}, { document: dataset })
    assert.match(result.sql, /\?/)
    assert.ok(result.features.includes("custom"))
    assert.deepEqual(result.result.rows, [])
    const stale = await details({ ...draft, componentId: "list", mode: "page",
        baseline: { ...draft.baseline, revision: draft.baseline.revision + 1 } })
    assert.equal(stale.statusCode, 409, stale.body)
    await restrict({ row: { field: "owner", value: "private-tenant" } })
    const before = calls.callCount()
    const protectedSql = await details({ kind: "draft", document: dataset, componentId: "list", mode: "rows" })
    assert.equal(protectedSql.statusCode, 200, protectedSql.body)
    const hidden = queryDetailsSchema.parse(protectedSql.json())
    assert.equal(hidden.sql, null)
    assert.deepEqual(hidden.parameters, [])
    assert.deepEqual(hidden.features, [])
    assert.doesNotMatch(protectedSql.body, privateValues)
    assert.equal(calls.callCount(), before)
})

test("row policies, masked fields and aggregate-only inputs never reveal the protected statement or its parameters", async t => {
    const { saved, draft, restrict, details, calls } = await fixture(t)
    async function hidden(input: object) {
        const response = await details(input)
        assert.equal(response.statusCode, 200, response.body)
        assert.doesNotMatch(response.body, privateValues)
        assert.doesNotMatch(response.body, /\bowner\b|\bSELECT\b/i)
        const metadata = queryDetailsSchema.parse(response.json())
        assert.equal(metadata.sql, null)
        assert.deepEqual(metadata.parameters, [])
        assert.deepEqual(metadata.features, [])
        assert.equal("rows" in metadata, false)
    }
    await restrict({ row: { field: "owner", value: "private-tenant" } })
    await hidden({ ...saved, componentId: "list", mode: "page", params })
    await hidden({ ...draft, componentId: "list", mode: "total", params })
    await hidden({ ...saved, componentId: "count", mode: "rows" })
    await restrict({ columns: [{ name: "name", mask: "full" }] })
    await hidden({ ...saved, componentId: "list", mode: "rows" })
    await restrict({ columns: [{ name: "amount", read: false, aggregate: true }] })
    await hidden({ ...saved, componentId: "sum", mode: "rows" })
    for (const source of [saved, draft]) {
        const denied = await details({ ...source, componentId: "list", mode: "rows" })
        assert.ok([400, 403].includes(denied.statusCode), denied.body)
        assert.doesNotMatch(denied.body, privateValues)
    }
    assert.equal(calls.callCount(), 0)
})

test("details reject missing authentication, history, stale revisions, injected SQL and invalid component parameters", async t => {
    const { saved, document, details, calls } = await fixture(t)
    const input = { ...saved, componentId: "list", mode: "page" }
    assert.equal((await details(input, { cookie: "" })).statusCode, 401)
    assert.equal((await details(input, { origin: "https://untrusted.invalid" })).statusCode, 403)
    assert.equal((await details({ ...input, revision: saved.revision + 1 })).statusCode, 409)
    for (const wrong of [
        { kind: "version", targetRevision: saved.revision },
        { sql: "SELECT * FROM records" }, { document }, { mode: "execute" },
        { componentId: "count", mode: "total" }, { componentId: "detail", mode: "rows" },
        { params: { table: { sorts: [{ field: "owner", direction: "asc" }] } } },
        { params: { rowKey: 7649102 } }, { params: { controls: { unbound: "private-literal" } } },
    ]) {
        const denied = await details({ ...input, ...wrong })
        assert.equal(denied.statusCode, 400, denied.body)
        assert.doesNotMatch(denied.body, privateValues)
    }
    assert.equal(calls.callCount(), 0)
})

test("a current revision number cannot legitimize an older workspace returned by the document read", async t => {
    const { app, headers, saved, store, details, calls } = await fixture(t)
    const old = store.requireWorkspace(saved.id)
    const changed = await app.inject({
        method: "PUT", url: root + "/" + saved.id, headers,
        payload: { revision: old.revision, document: { ...old.document, title: "New revision" } },
    })
    assert.equal(changed.statusCode, 200, changed.body)
    const revision = store.revision(saved.id)
    assert.equal(revision, old.revision + 1)
    // Only the document read is stale. The current revision check still reads the actual SQLite ledger.
    const staleRead = t.mock.method(WorkspaceStore.prototype, "requireWorkspace", (id: string) => {
        assert.equal(id, saved.id)
        return old
    })
    const response = await details({ ...saved, revision, componentId: "list", mode: "page" })
    assert.equal(staleRead.mock.callCount(), 1)
    assert.equal(response.statusCode, 409, response.body)
    assert.equal(response.json().code, "workspace_revision_conflict")
    assert.doesNotMatch(response.body, privateValues)
    assert.equal(calls.callCount(), 0)
})

test("a runtime sort cannot bypass a revoked saved sort permission on a saved table", async t => {
    const { datasourceId, store, restrict, post, details, calls } = await fixture(t)
    const storedTable = workspaceDocumentSchema.parse(documentFor(datasourceId))
    storedTable.queries[0]!.orderBy = { field: "name", direction: "asc" }
    const { id, revision } = store.create(storedTable)
    const request = { revision, componentId: "table", params: { orderBy: { field: "id", direction: "desc" } } }
    const read = () => post(root + "/" + id + "/query", request)
    const inspect = () => details({ ...request, kind: "saved", id, mode: "rows" })
    assert.equal((await read()).statusCode, 200)
    const allowed = await inspect()
    assert.equal(allowed.statusCode, 200, allowed.body)
    assert.match(allowed.json().sql, /ORDER BY .*id.*DESC/i)
    await restrict({ columns: [{ name: "name", sort: false }] })
    const before = calls.callCount()
    const denied = await read()
    assert.ok([400, 403].includes(denied.statusCode), denied.body)
    const protectedDetails = await inspect()
    assert.equal(protectedDetails.statusCode, denied.statusCode, protectedDetails.body)
    assert.equal(protectedDetails.json().code, denied.json().code)
    assert.doesNotMatch(protectedDetails.body, /\bSELECT\b|private-/i)
    assert.equal(calls.callCount(), before)
})
