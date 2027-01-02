import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { renameSync } from "node:fs"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { createApplication } from "../../server/application.js"
import { getQueryRelations } from "../../server/datasources/query.js"
import { resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { changedBindingQueries } from "../../server/workspaces/bindings.js"
import { WorkspaceService } from "../../server/workspaces/service.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { workspaceDocumentSchema, type WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { createFixture, tablePreview, WRITE_HEADERS } from "./fixture.js"
import { onNextSqliteProcess } from "./fixtures/sqlite-process.js"

const selection = { parent: { key: 1 } }
const defaultSorts = [{ field: "ref", direction: "desc" }]
const first = { defaultSorts, rows: [{ ref: 102, cost: 40 }], hasMore: true }
const second = { defaultSorts, rows: [{ ref: 101, cost: 10 }], hasMore: false }
const other = { defaultSorts, rows: [{ ref: 201, cost: 60 }], hasMore: false }
const empty = { defaultSorts, rows: [], hasMore: false }

async function setup(t: TestContext) {
    const { app, storage, directory, createSource, createSqliteFile, login } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "maintenance.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE devices (asset INTEGER PRIMARY KEY, label TEXT, region TEXT, enabled INTEGER);
            CREATE TABLE repairs (ref INTEGER PRIMARY KEY, device INTEGER, replacement INTEGER, outcome TEXT, cost INTEGER);
            INSERT INTO devices VALUES (1,'A','East',1), (2,'A','West',1), (3,'B','West',1), (4,'C','East',0);
            INSERT INTO repairs VALUES (101,1,2,'done',10), (102,1,2,'done',40), (103,1,2,'pending',50),
                (201,2,1,'done',60), (401,4,2,'done',70), (901,9,2,'done',80);
        `)
    } finally {
        db.close()
    }
    const datasourceId = await createSource(cookie, "设备库", path)
    const { sources, workspaces, sessions } = createApplication(storage)
    t.after(() => sources.close())
    const store = new WorkspaceStore(storage)
    const relationId = randomUUID()
    const relation = (from: string) => ({
        id: relationId, fromTable: "repairs", toTable: "devices", mappings: [{ from, to: "asset" }], description: "",
    })
    const preferences = await sources.updateMetadata(datasourceId, { ...(await sources.describe(datasourceId)).preferences, relations: [relation("device")] })
    async function binding() {
        const schema = await sources.describe(datasourceId)
        const relations = getQueryRelations(schema.tables, schema.preferences.relations, "sqlite", datasourceId)
        const mapping = resolveRowsRelation(datasourceId, "sqlite", schema.tables, relations, relationId)
        assert.ok(mapping)
        const { keyField, keyType, childField, mappingFingerprint } = mapping
        return { componentId: "devices", relationId, keyField, keyType, childField, mappingFingerprint }
    }
    const parent = {
        id: "assets", identity: "asset", inputs: ["region"],
        datasourceId,
        table: "devices",
        fields: ["asset", "label"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT asset, label FROM devices WHERE enabled = :p0",
        parameters: {"p0":1},
    }
    const child = {
        id: "jobs", identity: "ref",
        datasourceId,
        table: "repairs",
        fields: ["ref", "cost"],
        limit: 1,
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT ref, cost FROM repairs WHERE outcome = :p0 ORDER BY ref DESC",
        parameters: {"p0":"done"},
    }
    const devices = {
        id: "devices", type: "table", title: "设备", queryId: parent.id,
        controls: [{ id: "area", label: "区域", field: "region", valueType: "text", operator: "eq" }],
    }
    const jobs = {
        id: "repairs", type: "table", title: "维修记录", queryId: child.id, rowsFrom: await binding(),
        controls: [{ id: "cost", label: "费用", field: "cost", valueType: "integer", operator: "range" }],
    }
    const count = { id: "total", type: "count", title: "设备数", queryId: parent.id }
    const draft = { version: 3, title: "设备维修", queries: [parent, child], components: [devices, jobs, count] }
    const document = workspaceDocumentSchema.parse(draft)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload })
    const preview = (document: object, params: object = selection, baseline?: object, componentId = jobs.id) =>
        post("/api/workspaces/preview", { document, componentId, params, baseline })
    const save = (document: object) => post("/api/workspaces", document)
    async function open() {
        const saved = await save(document)
        assert.equal(saved.statusCode, 201, saved.body)
        const { id, revision } = saved.json<{ id: string; revision: number }>()
        const url = "/api/workspaces/" + id
        const query = (params: object = selection, componentId = jobs.id) => post(url + "/query", { revision, componentId, params })
        const update = (document: object) => app.inject({ method: "PUT", headers, url, payload: { document, revision } })
        return { id, revision, query, update, url }
    }
    return {
        datasourceId, devices, jobs, count, parent, child, draft, document, relation, binding, preferences, app, storage, store, headers,
        cookie, sessions, sources, workspaces, preview, save, open, post, path, login, connectOther: () => createSource(cookie, "备用库", path),
        independent: () => createSource(cookie, "部门库", createSqliteFile("open", ["服务部"])),
    }
}

test("device selection applies both tables' conditions, supports paging and never persists selected rows", async (t) => {
    const { app, headers, storage, store, datasourceId, devices, document, preview, open, sources } = await setup(t)
    assert.deepEqual((await preview(document)).json(), first)
    const { id, url, query } = await open()
    const restored = await app.inject({ url, headers })
    assert.deepEqual(restored.json().document, document)
    assert.deepEqual((await query({}, devices.id)).json().rows, [{ asset: 1, label: "A" }, { asset: 2, label: "A" }, { asset: 3, label: "B" }])
    for (const [params, expected] of [
        [selection, first],
        [{ ...selection, offset: 1 }, second],
        [{ ...selection, orderBy: { field: "cost", direction: "asc" } }, { ...second, hasMore: true }],
        [{ parent: { key: 1, controls: { area: "East" } }, controls: { cost: { to: 15 } } }, second],
        [{ parent: { key: 1, controls: { area: "West" } } }, empty],
        [{ parent: { key: 2 } }, other],
        [{ parent: { key: 3 } }, empty],
        [{ parent: { key: 4 } }, empty],
        [{ parent: { key: 9 } }, empty],
    ] as const) {
        const page = await query(params)
        assert.deepEqual(page.json(), expected)
    }
    assert.deepEqual(store.requireWorkspace(id).document, document)
    // Both endpoints are ordinary query tables, including when a restore bypasses WorkspaceStore.
    storage.db.prepare("UPDATE workspaces SET document = document WHERE id = ?").run(id)
    assert.equal(store.usesDatasource(datasourceId), true)
    const indexed = storage.db.prepare("SELECT DISTINCT table_name FROM workspace_references WHERE workspace_id = ? ORDER BY table_name")
    assert.deepEqual(indexed.pluck().all(id), ["devices", "repairs"])
    await assert.rejects(sources.remove(datasourceId), { code: "conflict" })
})

test("a related table total retains parent selection, both scopes and child table filters", async (t) => {
    const { app, headers, jobs, open, sources, datasourceId, preferences } = await setup(t)
    const { url, revision } = await open()
    const total = (params: object) => app.inject({
        method: "POST", url: url + "/query", headers: { ...headers, "x-shuriva-page-info": "total" },
        payload: { componentId: jobs.id, revision, params },
    })
    assert.deepEqual((await total(selection)).json(), { total: 2 })
    assert.deepEqual((await total({ ...selection, controls: { cost: { from: 20 } } })).json(), { total: 1 })
    assert.deepEqual((await total({ ...selection, table: { search: { fields: ["ref"], value: "102" } } })).json(), { total: 1 })
    assert.deepEqual((await total({ parent: { key: 1, controls: { area: "West" } } })).json(), { total: 0 })
    assert.deepEqual((await total({ parent: { key: 4 } })).json(), { total: 0 })
    assert.equal((await total({})).statusCode, 400)
    await sources.updateMetadata(datasourceId, { ...preferences, relations: [] })
    assert.equal((await total(selection)).statusCode, 400)
})

test("related reads reject missing, foreign or malformed controls and cannot be repurposed as count or detail", async (t) => {
    const { devices, jobs, child, parent, draft, document, preview, post, open, save, preferences, sources, connectOther } = await setup(t)
    const { query } = await open()
    for (const params of [
        {}, { rowKey: 1 }, { ...selection, rowKey: 1 }, { parent: { key: "1" } }, { parent: { key: 1.5 } },
        { parent: { key: Number.MAX_SAFE_INTEGER + 1 } }, { parent: { key: 1, query: parent } },
        { parent: { key: 1, controls: { cost: 20 } } }, { parent: { key: 1, controls: { area: false } } },
        { ...selection, controls: { area: "East" } }, { ...selection, search: { field: "cost", value: "10" } },
        { ...selection, orderBy: { field: "device", direction: "asc" } },
    ]) {
        const result = await query(params)
        assert.equal(result.statusCode, 400, result.body)
        assert.equal("rows" in result.json(), false)
    }
    assert.equal((await query(selection, devices.id)).statusCode, 400)
    const unbound = tablePreview(child)
    assert.equal((await post("/api/workspaces/preview", unbound)).statusCode, 200)
    assert.equal((await post("/api/workspaces/preview", { ...unbound, params: selection })).statusCode, 400)
    const otherSource = await connectOther()
    await sources.updateMetadata(otherSource, { ...preferences, revision: (await sources.describe(otherSource)).preferences.revision })
    const otherQueries = draft.queries.map((query) => ({ ...query, datasourceId: otherSource }))
    const wrongMapping = (changed: object) => ({
        ...draft, components: [devices, { ...jobs, rowsFrom: { ...jobs.rowsFrom, ...changed } }],
    })
    for (const invalid of [
        wrongMapping({ componentId: jobs.id }), wrongMapping({ childField: "replacement" }), wrongMapping({ keyType: "text" }),
        wrongMapping({ mappingFingerprint: "x".repeat(43) }), wrongMapping({ relationId: randomUUID() }),
        { ...draft, queries: [parent, otherQueries[1]] }, { ...draft, queries: otherQueries },
        { ...draft, queries: [{ ...parent, sql: parent.sql.replace("SELECT", "SELECT DISTINCT") }, child] },
        { ...draft, queries: [{ ...parent, fields: ["label"], identity: undefined,
            sql: "SELECT label FROM devices WHERE enabled = :p0 GROUP BY label" }, child] },
        { ...draft, queries: [parent, { ...child, sql: child.sql.replace("SELECT", "SELECT DISTINCT") }] },
        { ...draft, components: [devices, jobs, { id: "n", type: "count", title: "计数", queryId: child.id }] },
        { ...draft, components: [devices, jobs, { ...jobs, id: "copy", rowsFrom: undefined }] },
        { ...draft, components: [devices, jobs, { id: "d", type: "detail", title: "详情", queryId: "d",
            rowFrom: { componentId: jobs.id, keyField: "ref" } }], queries: [parent, child, { ...child, id: "d" }] },
    ]) {
        const denied = await preview(invalid)
        assert.equal(denied.statusCode, 400, denied.body)
        assert.equal((await save(invalid)).statusCode, 400)
    }
    assert.deepEqual((await preview(document)).json(), first)
})

test("revoking a relation key invalidates saved reads and parent edits revalidate both ends", async (t) => {
    const { sources, datasourceId, parent, child, devices, jobs, preferences, document, draft, open, preview } = await setup(t)
    const { id, revision, query, update } = await open()
    const baseline = { id, revision }
    assert.deepEqual((await query()).json(), first)
    assert.deepEqual((await preview(document, selection, baseline)).json(), first)
    await sources.updateMetadata(datasourceId, {
        ...preferences, access: { version: 3, tables: preferences.access.tables.map(t => ({
            ...t, columns: t.columns.filter(c => t.name === "devices" || ["ref", "cost", "outcome"].includes(c.name)),
        })) },
    })
    assert.equal((await query()).statusCode, 403)
    assert.equal((await preview(document, selection, baseline)).statusCode, 403)
    assert.equal((await preview(document)).statusCode, 403)
    for (const modified of [
        { ...draft, queries: [{ ...parent, parameters: { p0: 0 } }, child] },
        { ...draft, components: [{ ...devices, controls: [] }, jobs] },
    ]) {
        const parsed = workspaceDocumentSchema.parse(modified)
        assert.deepEqual(changedBindingQueries(parsed, document), new Set([parent.id, child.id]))
        assert.equal((await preview(modified, { ...selection, offset: 1 }, baseline)).statusCode, 403)
        assert.equal((await update(modified)).statusCode, 403)
    }
    const styled = { ...draft, components: [{ ...devices, title: "新设备",
        columns: [{ field: "asset", width: 144 }],
        views: [{ name: "按设备查看", columns: [{ field: "asset", order: 0 }] }],
    }, jobs] }
    assert.deepEqual(changedBindingQueries(workspaceDocumentSchema.parse(styled), document), new Set())
    assert.equal((await preview(styled, selection, baseline)).statusCode, 403)
    assert.equal((await update(styled)).statusCode, 403)
})

test("count-only conditions do not rebind a child without AI value access", async (t) => {
    const { sources, preferences, datasourceId, parent, devices, jobs, count, draft, document, preview, open, post } = await setup(t)
    const { id, revision, update, url } = await open()
    await sources.updateMetadata(datasourceId, {
        ...preferences, access: { version: 3, tables: preferences.access.tables.map(t => ({
            ...t, columns: t.columns.map(c => ({ ...c, allowAiValues: t.name === "devices", permissionOrigin: "user" })),
        })) },
    })
    const card = { ...count, filters: [{ field: "asset", operator: "eq", value: 1 }] }
    const edited = workspaceDocumentSchema.parse({ ...draft, components: [devices, jobs, card] })
    assert.deepEqual(changedBindingQueries(edited, document), new Set([parent.id]))
    assert.deepEqual((await preview(edited, {}, { id, revision }, count.id)).json().rows, [{ count: 1 }])
    assert.deepEqual((await preview(edited, selection, { id, revision })).json(), first)
    const saved = await update(edited)
    assert.equal(saved.statusCode, 200, saved.body)
    const result = await post(url + "/query", { revision: saved.json().revision, componentId: jobs.id, params: selection })
    assert.deepEqual(result.json(), first)
})

test("relation replacement under one ID blocks the old mapping without breaking the parent or siblings", async (t) => {
    const { sources, preferences, datasourceId, relation, binding, open, preview, document, devices, jobs, count, store, draft, post } =
        await setup(t)
    const { id, revision, query, update } = await open()
    const next = await sources.updateMetadata(datasourceId, { ...preferences, relations: [relation("replacement")] })
    for (const response of [await query(), await preview(document, selection, { id, revision }), await update(document)]) {
        assert.equal(response.statusCode, 400)
        assert.equal(response.json().code, "workspace_invalid_rows_binding")
        assert.doesNotMatch(response.body, /replacement|"rows"/)
    }
    assert.deepEqual(store.requireWorkspace(id).document, document)
    assert.equal((await query({}, devices.id)).statusCode, 200)
    assert.deepEqual((await query({}, count.id)).json().rows, [{ count: 3 }])
    const rebound = { ...draft, components: [devices, { ...jobs, rowsFrom: await binding() }, count] }
    assert.deepEqual((await preview(rebound)).json(), other)
    const saved = await update(rebound)
    assert.equal(saved.statusCode, 200, saved.body)
    const read = (componentId: string, params = {}) =>
        post("/api/workspaces/" + id + "/query", { revision: saved.json().revision, componentId, params })
    assert.deepEqual((await read(jobs.id, selection)).json(), other)
    await sources.updateMetadata(datasourceId, { ...next, relations: [] })
    assert.equal((await read(jobs.id, selection)).statusCode, 400)
    assert.equal((await read(devices.id)).statusCode, 200)
})

test("an offline parent source cannot block a table from an independent source", async (t) => {
    const { independent, draft, workspaces, path, jobs, devices } = await setup(t)
    const separate = {
        id: "teams",
        datasourceId: await independent(),
        table: "records",
        fields: ["name"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT name FROM records",
    }
    const { id, revision } = await workspaces.create(workspaceDocumentSchema.parse({
        ...draft, queries: [...draft.queries, separate],
        components: [...draft.components, { id: "teams", type: "table", title: "部门", queryId: separate.id }],
    }))
    renameSync(path, path + ".offline")
    const read = (component: string, params = {}) => workspaces.queryResult(id, revision, component, params, { sessionScope: "same" })
    const [, , teams] = await Promise.all([
        assert.rejects(read(jobs.id, selection), { code: "unavailable" }),
        assert.rejects(read(devices.id), { code: "unavailable" }),
        read("teams"),
    ])
    assert.deepEqual(teams.rows, [{ name: "服务部" }])
    const total = (idOfTable: string) => workspaces.queryResult(id, revision, idOfTable, {}, { sessionScope: "same", tableTotal: true })
    const [, independentTotal] = await Promise.all([
        assert.rejects(total(devices.id), { code: "unavailable" }),
        total("teams"),
    ])
    assert.deepEqual(independentTotal.rows, [{ count: 1 }])
})

test("disabled actions refuse new bindings, component previews and saved reads and never fall back to unfiltered child reads", async (t) => {
    const { sources, store, document, workspaces, devices, jobs, parent, open } = await setup(t)
    const { id, revision } = await open()
    const standalone = workspaceDocumentSchema.parse({
        version: 3, title: "设备", queries: [parent],
        components: [{ type: "table", id: devices.id, title: devices.title, queryId: parent.id }],
    })
    const old = await workspaces.create(standalone)
    const basic = new WorkspaceService(store, sources, new ReadActionCatalog(["schema.describe", "data.query"]))
    const disabled = new WorkspaceService(store, sources, new ReadActionCatalog(["schema.describe"]))
    const calls = t.mock.method(sources, "execute")
    const reason = { reason: "workspace_action_unavailable" }
    await assert.rejects(basic.create(document), reason)
    await assert.rejects(basic.preview({ document, componentId: jobs.id, params: selection }), reason)
    await assert.rejects(basic.query(id, revision, jobs.id, selection), reason)
    await assert.rejects(basic.queryResult(id, revision, jobs.id, selection, { tableTotal: true }), reason)
    await assert.rejects(disabled.create(standalone), reason)
    await assert.rejects(disabled.preview({ document: standalone, componentId: devices.id }), reason)
    await assert.rejects(disabled.preview({ document, componentId: devices.id }), reason)
    await assert.rejects(disabled.query(old.id, old.revision, devices.id), reason)
    await assert.rejects(disabled.queryResult(old.id, old.revision, devices.id, {}, { tableTotal: true }), reason)
    assert.equal(calls.mock.callCount(), 0)
    assert.deepEqual(basic.requireWorkspace(id).document, document)
    assert.equal((await basic.query(id, revision, devices.id)).length, 3)
    const renamed = await basic.update(id, revision, { ...document, title: "已重命名" })
    assert.deepEqual(renamed.document.components, document.components)
})

test("in-flight sharing separates parent keys, filters and sessions and rechecks each reader's source revision", async (t) => {
    const { sources, preferences, datasourceId, workspaces, jobs, open } = await setup(t)
    const { id, revision } = await open()
    const run = (params: WorkspaceRuntimeParams, sessionScope = "same") =>
        workspaces.queryResult(id, revision, jobs.id, params, { sessionScope, pageInfo: true })
    const execute = sources.execute.bind(sources)
    let revoke = false
    const calls = t.mock.method(sources, "execute", async (...args: Parameters<typeof execute>) => {
        const rows = await execute(...args)
        if (revoke) await sources.updateMetadata(datasourceId, { ...preferences, relations: [] })
        return rows
    })
    const simultaneous = await Promise.all([
        run(selection), run(selection), run({ parent: { key: 2 } }), run({ parent: { key: 1, controls: { area: "West" } } }),
        run(selection, "another"),
    ])
    assert.deepEqual(simultaneous, [first, first, other, empty, first])
    assert.equal(calls.mock.callCount(), 4)
    revoke = true
    await Promise.all([1, 2].map(() => assert.rejects(run(selection), { reason: "workspace_source_changed" })))
    assert.equal(calls.mock.callCount(), 5)
})

test("a concurrent workspace change or session revocation withholds each pending result", async (t) => {
    const { sessions, cookie, open, store, document } = await setup(t)
    const duringRead = async (change: (id: string, revision: number) => void, status: number) => {
        const { id, revision, query } = await open()
        const stop = onNextSqliteProcess("sqlite", () => change(id, revision))
        try {
            const result = await query()
            assert.equal(result.statusCode, status)
            assert.doesNotMatch(result.body, /"rows"|102/)
        } finally {
            stop()
        }
    }
    await duringRead((id, revision) => store.update(id, revision, document), 409)
    await duringRead(() => sessions.logout(cookie.split("=")[1]), 401)
})

test("logout during binding validation prevents both a create receipt and a workspace update", async (t) => {
    const { app, headers, login, cookie, sessions, document, store, storage } = await setup(t)
    const key = randomUUID()
    const revoke = async (cookie: string, method: "POST" | "PUT", url: string, payload: object) => {
        let started = false
        const onWorker = () => {
            started = true
            sessions.logout(cookie.split("=")[1])
        }
        const stop = onNextSqliteProcess("sqlite", onWorker)
        try {
            const response = await app.inject({ method, url, headers: { ...headers, cookie, "idempotency-key": key }, payload })
            assert.ok(started)
            assert.equal(response.statusCode, 401, response.body)
        } finally {
            stop()
        }
    }
    await revoke(cookie, "POST", "/api/workspaces", document)
    assert.deepEqual(store.summaries(), [])
    assert.equal(storage.db.prepare("SELECT 1 FROM create_receipts WHERE operation_key = ?").get(key), undefined)
    const token = await login()
    const created = await app.inject({
        method: "POST", url: "/api/workspaces", headers: { ...headers, cookie: token, "idempotency-key": key }, payload: document,
    })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    await revoke(token, "PUT", "/api/workspaces/" + id, { revision, document: { ...document, title: "不应保存" } })
    assert.deepEqual(store.requireWorkspace(id), created.json())
})

test("an independent chart cannot override parent and child conditions in saved reads, totals or previews", async t => {
    const { devices, jobs, draft, post, preview, save, datasourceId, app, headers, sources, preferences } = await setup(t)
    const regions = {
        id: "regions",
        datasourceId,
        table: "devices",
        fields: ["region", "n"],
        inputs: ["label"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT region, COUNT(asset) AS n FROM devices WHERE asset < :p0 GROUP BY region",
        parameters: {"p0":3},
        annotations: { measures: [{ field: "asset", fn: "count", as: "n" }], dimensions: ["region"] },
    }
    const chart = { id: "distribution", type: "chart", chartType: "bar", title: "区域设备", queryId: regions.id,
        xField: "region", yField: "n",
        pageFilters: [{ id: "deviceName", field: "label", label: "名称", operator: "eq", valueType: "text" }] }
    const document = { ...draft, queries: [...draft.queries, regions], components: [chart, ...draft.components] }
    const saved = await save({ document, initialDocument: { ...document, title: "旧版" } })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = "/api/workspaces/" + id + "/query"
    const read = (params: object) => post(url, { componentId: jobs.id, revision, params })
    const east = { componentId: chart.id, value: "East", controls: { deviceName: "A" } }
    const historical = await app.inject({
        method: "POST", url: "/api/workspaces/" + id + "/versions/query",
        headers: { ...headers, [VERSION_READ_HEADER]: randomUUID() },
        payload: { revision, targetRevision: 0, componentId: jobs.id, params: { parent: { key: 1, link: east } } },
    })
    assert.equal(historical.statusCode, 400)
    for (const [parent, expected, total] of [
        [{ key: 1 }, first, 2],
        [{ key: 2 }, other, 1],
        [{ key: 2, controls: { area: "East" } }, empty, 0],
    ] as const) {
        const params = { parent }
        const [rows, count, scratch] = await Promise.all([read(params), app.inject({
            method: "POST", url, headers: { ...headers, "x-shuriva-page-info": "total" },
            payload: { componentId: jobs.id, revision, params },
        }), preview(document, params)])
        assert.deepEqual(rows.json(), expected)
        assert.deepEqual(scratch.json(), expected)
        assert.deepEqual(count.json(), { total })
    }
    for (const params of [{ link: east, ...selection }, { parent: { key: 1, link: east } },
        { parent: { key: 1, link: { ...east, controls: { area: "East" } } } },
        { parent: { key: 1, link: { ...east, componentId: devices.id } } }]) {
        assert.equal((await read(params)).statusCode, 400)
        assert.equal((await preview(document, params)).statusCode, 400)
    }
    const access = structuredClone(preferences.access)
    for (const table of access.tables) table.columns = table.columns.filter(c => c.name !== "region")
    await sources.updateMetadata(datasourceId, { ...preferences, access })
    assert.ok([400, 403].includes((await read({ parent: { key: 1, link: east } })).statusCode))
})

test("chart selection narrows a pivot before grouping and counts the filtered groups", async t => {
    const { datasourceId, save, post, headers, app } = await setup(t)
    const measures = [{ field: "asset", fn: "count", as: "n" }]
    const base = { datasourceId, table: "devices", operation: { id: "data.query", version: 2 } }
    const chart = { id: "regions", title: "区域", queryId: "areas", type: "chart", chartType: "bar",
        xField: "region", yField: "n" }
    const table = { id: "pivot", title: "状态", type: "table", queryId: "groups",
        subview: { ownerId: chart.id, event: "point", mode: "drawer", title: "分组" },
        recordView: { kind: "pivot", rowField: "region", columnField: "label", valueField: "n" } }
    const saved = await save({ version: 3, title: "透视", components: [chart, table], queries: [
        { ...base, id: "areas", fields: ["region", "n"], annotations: { dimensions: ["region"], measures }, sql: "SELECT region, COUNT(asset) AS n FROM devices GROUP BY region" },
        { ...base, id: "groups", fields: ["region", "label", "n"], annotations: { dimensions: ["region","label"], measures },
            sql: "SELECT region, label, COUNT(asset) AS n FROM devices WHERE enabled = 1 GROUP BY region, label" },
    ] })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = "/api/workspaces/" + id + "/query"
    const payload = { componentId: table.id, revision, params: { link: { componentId: chart.id, value: "East" } } }
    assert.deepEqual((await post(url, payload)).json(), { rows: [{ region: "East", label: "A", n: 1 }], hasMore: false })
    const total = await app.inject({ method: "POST", url, headers: { ...headers, "x-shuriva-page-info": "total" }, payload })
    assert.deepEqual(total.json(), { total: 1 })
})

test("a standalone preview rechecks metadata after the read before returning any rows", async t => {
    const { sources, workspaces, parent, devices, preferences, datasourceId } = await setup(t)
    const document = workspaceDocumentSchema.parse({ version: 3, title: "设备", queries: [parent], components: [devices] })
    const input = { document, componentId: devices.id }
    assert.ok((await workspaces.preview(input)).length)
    const execute = sources.execute.bind(sources)
    t.mock.method(sources, "execute", async (...args: Parameters<typeof execute>) => {
        const rows = await execute(...args)
        await sources.updateMetadata(datasourceId, { ...preferences, relations: [] })
        return rows
    })
    await assert.rejects(workspaces.preview(input), { reason: "workspace_source_changed" })
})
