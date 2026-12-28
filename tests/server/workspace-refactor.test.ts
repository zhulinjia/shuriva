import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { renameSync } from "node:fs"
import { test } from "node:test"
import { assertClarification, assertDraft, fixtureAccess, fixturePrepareRead, scriptedTurn } from "../fixtures/assistant-input.js"
import { compileQuery } from "../../server/datasources/query.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import {
    componentReadKey,
    tableInteractionKey,
} from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("preview requires component context and rejects retired fixed filters just like a new save", async (t) => {
    const { app, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "Orders", createSqliteFile("open", ["one"]))
    const document = { ...documentFor(id), version: 2 }
    const query = document.queries[0]!
    query.filters.push({ field: "id", operator: "eq", value: "abc" })
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload })
    const raw = await post("/api/workspaces/preview", documentFor(id).queries[0]!)
    assert.equal(raw.statusCode, 400)
    const results = [
        await post("/api/workspaces/preview", { document, componentId: "table" }),
        await post("/api/workspaces", document),
    ]
    assert.deepEqual(results.map((result) => result.statusCode), [400, 400])
    for (const result of results) {
        assert.ok(result.json().error)
        assert.doesNotMatch(result.body, /"rows"|"revision"/)
    }
})

test("retired metric references cannot silently become unfiltered SQL in previews, saves or stored workspaces", async t => {
    const { app, storage, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("open", ["one", "two"])
    const datasourceId = await createSource(cookie, "Orders", path)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "订单",
        queries: [{ id: "q", datasourceId, operation: { id: "data.query", version: 2 }, table: "records",
            sql: "SELECT COUNT(id) AS total FROM records", fields: ["total"] }],
        components: [{ type: "metric", id: "card", title: "订单数", queryId: "q", field: "total" }],
    })
    const query = { ...document.queries[0]!, metricId: randomUUID() }
    const retired = { ...document, queries: [query] }
    const source = { id: datasourceId, name: "Orders", engine: "sqlite" as const, config: { path } }
    const tables = [{ name: "records", columns: [{ name: "id", type: "INTEGER" }] }]
    assert.doesNotThrow(() => compileQuery(source, document.queries[0]!, tables))
    assert.throws(() => compileQuery(source, query, tables), { reason: "workspace_invalid_params" })
    const detail = { ...document.queries[0]!, id: "detail", sql: "SELECT id FROM records", fields: ["id"] }
    const inspect = (scopeOwner: WorkspaceQuery) => compileQuery(source, detail, tables, "rows", [], { scopeOwner })
    assert.doesNotThrow(() => inspect(document.queries[0]!))
    assert.throws(() => inspect(query), { reason: "workspace_invalid_params" })

    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload })
    const created = await post("/api/workspaces", document)
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const url = "/api/workspaces/" + id
    const update = (value: object) => app.inject({ method: "PUT", url, headers, payload: { revision, document: value } })
    const read = () => post(url + "/query", { revision, componentId: "card" })
    for (const denied of [
        await post("/api/workspaces", retired),
        await post("/api/workspaces/preview", { baseline: { id, revision }, document: retired, componentId: "card" }),
        await update(retired),
    ]) assert.equal(denied.statusCode, 400, denied.body)
    assert.deepEqual((await read()).json().rows, [{ total: 2 }])
    assert.deepEqual(new WorkspaceStore(storage).requireWorkspace(id).document, document)

    const raw = JSON.stringify(retired)
    storage.db.prepare("UPDATE workspaces SET document = ? WHERE id = ?").run(raw, id)
    for (const denied of [await read(), await update(document)]) {
        assert.equal(denied.statusCode, 409, denied.body)
        assert.equal(denied.json().code, "workspace_document_unavailable")
    }
    assert.deepEqual(storage.db.prepare("SELECT revision, document FROM workspaces WHERE id = ?").get(id), { revision, document: raw })
})

test("a saved revision cannot exempt SQL parameters from validation on read, preview or update", async (t) => {
    const { app, storage, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const source = await createSource(cookie, "Orders", createSqliteFile("open", ["one", "two"]))
    const other = await createSource(cookie, "Other", createSqliteFile("open", ["another"]))
    const original = workspaceDocumentSchema.parse(documentFor(source))
    const query = original.queries[0]!
    query.fields = ["name"]
    delete query.identity
    query.sql = "SELECT name FROM records WHERE id = :key AND status = :state"
    query.parameters = { state: "open" }
    const { id, revision } = new WorkspaceStore(storage).create(original)
    const draft = structuredClone(original)
    draft.queries[0]!.limit = 3
    const preview = (document: typeof draft, baseline?: object) => app.inject({
        method: "POST", url: "/api/workspaces/preview", headers, payload: { document, componentId: "table", baseline },
    })
    const baseline = { id, revision }
    const url = "/api/workspaces/" + id
    const read = (current: number) => app.inject({ method: "POST", url: url + "/query", headers,
        payload: { componentId: "table", revision: current } })
    const update = () => app.inject({ method: "PUT", url, headers, payload: { document: draft, revision } })
    for (const result of [await preview(draft, baseline), await read(revision), await update()]) {
        assert.equal(result.statusCode, 400, result.body)
        assert.equal(result.json().code, "sql_invalid")
    }
    assert.equal((await preview(draft)).json().code, "sql_invalid")
    assert.equal((await preview(draft, { ...baseline, document: draft })).statusCode, 400)
    for (const change of ["value", "unused", "source"]) {
        const changed = structuredClone(draft)
        const current = changed.queries[0]!
        if (change === "source") current.datasourceId = other
        if (change === "value") current.parameters = { state: "closed" }
        if (change === "unused") current.parameters = { state: "open", key: 1, extra: 2 }
        assert.equal((await preview(changed, baseline)).json().code, "sql_invalid")
    }
    draft.queries[0]!.parameters = { state: "open", key: 1 }
    const accepted = await preview(draft, baseline)
    assert.equal(accepted.statusCode, 200, accepted.body)
    assert.deepEqual(accepted.json().rows, [{ name: "one" }])
    const updated = await update()
    assert.equal(updated.statusCode, 200, updated.body)
    assert.equal((await preview(draft, baseline)).json().code, "workspace_revision_conflict")
    const saved = await read(revision + 1)
    assert.deepEqual(saved.json().rows, accepted.json().rows)
})

test("a caption edit survives an unrelated outage but a changed offline binding cannot be saved", async (t) => {
    const { app, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const secondPath = createSqliteFile("closed", ["two"])
    const first = await createSource(cookie, "A", createSqliteFile("open", ["one"]))
    const second = await createSource(cookie, "B", secondPath)
    const original = workspaceDocumentSchema.parse({
        version: 2,
        title: "Counts",
        queries: [first, second].map((datasourceId, index) => ({
            id: String(index),
            datasourceId,
            table: "records",
            fields: ["id"],
            inputs: ["status"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT id FROM records",
            identity: "id",
        })),
        components: [
            { type: "count", queryId: "0", id: "a", title: "A" },
            { type: "count", queryId: "1", id: "b", title: "B" },
        ],
    })
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: original })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const url = `/api/workspaces/${id}`
    renameSync(secondPath, `${secondPath}.offline`)
    const renamed = structuredClone(original)
    renamed.components[0]!.title = "Open"
    const updated = await app.inject({ method: "PUT", url, headers, payload: { revision, document: renamed } })
    assert.equal(updated.statusCode, 200, updated.body)
    assert.equal(updated.json().revision, revision + 1)
    const changed = structuredClone(renamed)
    changed.queries[1]!.fields = ["status"]
    changed.queries[1]!.sql = "SELECT status FROM records"
    delete changed.queries[1]!.identity
    const denied = await app.inject({ method: "PUT", url, headers, payload: { revision: revision + 1, document: changed } })
    assert.equal(denied.statusCode, 503, denied.body)
    const stored = await app.inject({ url, headers })
    assert.equal(stored.json().revision, revision + 1)
    assert.deepEqual(stored.json().document, renamed)

    const filtered = structuredClone(renamed)
    const card = filtered.components[0]!
    assert.ok(card.type === "count")
    const edit = (document: typeof filtered) => app.inject({ method: "PUT", url, headers, payload: { revision: revision + 1, document } })
    card.filters = [{ field: "id", operator: "eq", value: "abc" }]
    const invalid = await edit(filtered)
    assert.equal(invalid.statusCode, 400, invalid.body)
    assert.equal(invalid.json().code, "workspace_invalid_count_filter")
    card.filters = [{ field: "status", operator: "eq", value: "closed" }]
    const saved = await edit(filtered)
    assert.equal(saved.statusCode, 200, saved.body)
    assert.equal(saved.json().revision, revision + 2)
    assert.deepEqual(saved.json().document.components[1], original.components[1])
    const payload = { componentId: "a", revision: revision + 2 }
    const count = await app.inject({ method: "POST", url: `${url}/query`, headers, payload })
    assert.equal(count.statusCode, 200, count.body)
    assert.deepEqual(count.json().rows, [{ count: 0 }])

    const rebound = structuredClone(filtered)
    rebound.queries[0]!.datasourceId = second
    const rejected = await app.inject({ method: "PUT", url, headers, payload: { revision: revision + 2, document: rebound } })
    assert.equal(rejected.statusCode, 503, rejected.body)
    const latest = await app.inject({ url, headers })
    assert.equal(latest.json().revision, revision + 2)
    assert.deepEqual(latest.json().document, filtered)
})

test("a title-only model edit cannot silently change query semantics", async () => {
    const id = randomUUID()
    const current = workspaceDocumentSchema.parse({ ...documentFor(id), version: 2 })
    const result = { ...structuredClone(current), title: "订单概览" }
    const sources = {
        getPublic: () => ({ id, name: "Orders", engine: "sqlite" as const }),
        describe: async () => ({
            tables: [{
                name: "records",
                kind: "table" as const,
                columns: [{ name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false },
                    { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" }],
            }],
            warnings: [],
            preferences: { ...emptyDatasourcePreferences(), access: fixtureAccess({ records: ["id", "name", "status"] }) },
        }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
    } as const
    const edit = (instruction: string) => scriptedTurn(sources, { instruction, current, datasourceIds: [id] }, "operations", () => ({
        operations: [{ type: "workspace.rename", title: result.title }],
        ...(JSON.stringify(result.queries) === JSON.stringify(current.queries) ? {} : { queries: result.queries }),
    }))
    const title = "只把工作台标题改为订单概览"
    assert.deepEqual(assertDraft(await edit(title)), { ...current, title: result.title })
    const query = result.queries[0]!
    query.sql += " WHERE status = :state"
    query.parameters = { state: "open" }
    assertClarification(await edit(title))
    query.sql = current.queries[0]!.sql
    delete query.parameters
    query.limit = 1
    assertClarification(await edit(title))
    assertClarification(await edit(`${title}，筛选保持不变`))
})

test("control labels preserve table and count reads and table interaction state", () => {
    const base = documentFor(randomUUID())
    const build = ({ label = "Status", field = "status", localValue = "A", pageValue = "open", receiveName = false } = {}) => {
        const status = { id: "filter", label, field, operator: "eq", valueType: "text", defaultValue: pageValue }
        const name = { id: "name", label: "Name", field: "name", operator: "eq", valueType: "text" }
        return workspaceDocumentSchema.parse({
            ...base, components: [
                {
                    ...base.components[0], pageFilters: [status, name],
                    controls: [{ ...name, id: "local", label: "Match", defaultValue: localValue }],
                },
                { id: "count", type: "count", title: "Total", queryId: "records", pageFilters: receiveName ? [status, name] : [status] },
            ],
        })
    }
    const keys = (document: ReturnType<typeof build>) => ({
        table: componentReadKey(document, "table"),
        count: componentReadKey(document, "count"),
        interaction: tableInteractionKey(document, "table"),
    })
    const before = keys(build())
    assert.deepEqual(keys(build({ label: "Payment state" })), before)
    for (const updated of [build({ field: "name" }), build({ pageValue: "closed" })]) {
        const changed = keys(updated)
        assert.notEqual(changed.table, before.table)
        assert.notEqual(changed.count, before.count)
        assert.notEqual(changed.interaction, before.interaction)
    }
    const local = keys(build({ localValue: "B" }))
    assert.notEqual(local.table, before.table)
    assert.equal(local.count, before.count)
    assert.notEqual(local.interaction, before.interaction)
    const promoted = keys(build({ receiveName: true }))
    assert.equal(promoted.table, before.table)
    assert.notEqual(promoted.count, before.count)
    assert.notEqual(promoted.interaction, before.interaction)
})
