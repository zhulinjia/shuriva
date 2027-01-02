import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import { getQueryRelations } from "../../server/datasources/query.js"
import { resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { VERSION_READ_HEADER, versionPreviewSchema, versionQueryPageSchema, workspaceVersionsSchema } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

async function historyFixture(t: TestContext) {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "History", createSqliteFile("history", []))
    const document = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 3 })
    const headers = { ...WRITE_HEADERS, cookie }
    const path = "/api/workspaces"
    async function create(payload: object, key = randomUUID()) {
        const response = await app.inject({ method: "POST", url: path, headers: { ...headers, "idempotency-key": key }, payload })
        assert.equal(response.statusCode, 201, response.body)
        return workspaceResponseSchema.parse(response.json())
    }
    async function read(id: string) {
        const response = await app.inject({ method: "GET", url: path + "/" + id, headers })
        assert.equal(response.statusCode, 200, response.body)
        return workspaceResponseSchema.parse(response.json())
    }
    async function versions(id: string) {
        const response = await app.inject({ method: "GET", url: path + "/" + id + "/versions", headers })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        const raw = response.json()
        const result = workspaceVersionsSchema.parse(raw)
        assert.deepEqual(raw, result)
        return result
    }
    const put = (id: string, payload: object) => app.inject({ method: "PUT", url: path + "/" + id, headers, payload })
    const preview = (id: string, route: "preview" | "query", payload: object) => app.inject({
        method: "POST", url: `${path}/${id}/versions/${route}`, payload,
        headers: route === "query" ? { ...headers, "x-shuriva-page-info": "1", [VERSION_READ_HEADER]: randomUUID() } : headers,
    })
    async function update(id: string, revision: number, change: object) {
        const response = await put(id, { revision, ...change })
        assert.equal(response.statusCode, 200, response.body)
        const saved = workspaceResponseSchema.parse(response.json())
        assert.equal(saved.id, id)
        assert.equal(saved.revision, revision + 1)
        return saved
    }
    const snapshots = storage.db.prepare<[string], { payload: string }>("SELECT payload FROM workspace_history WHERE workspace_id = ?")
    return { app, storage, headers, path, document, create, read, versions, preview, put, update, snapshots, createSource, createSqliteFile }
}

test("retired display columns cannot be read, previewed or restored by silently rewriting a snapshot", async (t) => {
    const { app, storage, document, headers, path, read, preview, put, snapshots } = await historyFixture(t)
    const computed = [{ field: "extra", label: "组合", operation: "concat", fields: ["name", "status"], separator: "-" }]
    const invalid = structuredClone(document)
    Object.assign(invalid.components[0]!, { computed, columns: [{ field: "extra", label: "组合" }] })
    assert.equal(workspaceProposalSchema.safeParse(invalid).success, false)
    assert.equal(workspaceDocumentSchema.safeParse(invalid).success, false)
    const { id, revision } = new WorkspaceStore(storage).create(document, invalid)
    const before = snapshots.all(id)
    assert.equal((await put(id, { revision, document: invalid })).statusCode, 400)
    const target = { revision, targetRevision: 0 }
    const result = await preview(id, "preview", target)
    assert.equal(result.statusCode, 409, result.body)
    assert.doesNotMatch(result.body, /computed|extra|组合/)
    assert.equal((await put(id, { ...target, history: "restore" })).statusCode, 409)
    assert.equal((await put(id, { revision, history: "undo" })).statusCode, 409)
    assert.deepEqual((await read(id)).document, document)
    assert.deepEqual(snapshots.all(id), before)

    storage.db.prepare("UPDATE workspaces SET document = ? WHERE id = ?").run(JSON.stringify(invalid), id)
    const response = await app.inject({ method: "GET", url: path + "/" + id, headers })
    assert.equal(response.statusCode, 409, response.body)
    assert.equal(response.json().code, "workspace_document_unavailable")
    assert.doesNotMatch(response.body, /computed|extra|组合/)
})

test("version preview renders only the selected layout and executes its original private conditions without writing", async (t) => {
    const { storage, document, read, preview, snapshots, versions } = await historyFixture(t)
    const fixed = randomUUID()
    const card = randomUUID()
    const initial = randomUUID()
    const description = randomUUID()
    const fingerprint = "b".repeat(64)
    const original = workspaceDocumentSchema.parse({
        ...document, title: "Original", description,
        queries: [{ ...document.queries[0], sql: "SELECT id, name, status FROM records WHERE name = :name", parameters: { name: fixed } }, {
            ...document.queries[0], id: "totals", fields: ["status", "amount"], identity: undefined,
            sql: "SELECT status, COUNT(id) AS amount FROM records GROUP BY status HAVING COUNT(id) > 0",
        }],
        components: [{
            ...document.components[0], columns: [{ field: "status", label: "状态", width: 172 }],
            pageFilters: [{ id: "state", label: "状态", field: "status", operator: "eq", valueType: "text", defaultValue: initial }],
        }, {
            id: "total", title: "Count", type: "count", queryId: "records",
            filters: [{ field: "name", operator: "ne", value: card }],
            pageFilters: [{ id: "state", label: "状态", field: "status", operator: "eq", valueType: "text", defaultValue: initial }],
        }, {
            id: "chart", title: "Counts", type: "chart", queryId: "totals", chartType: "bar", xField: "status", yField: "amount",
        }],
        actions: [{
            id: "export", version: 1, operation: "file.export", trigger: { componentId: "table", event: "pageSubmit" },
            bindingFingerprint: fingerprint,
        }],
    })
    // A retained action can outlive its grant. The preview must not expose its binding or enable it.
    const { id, revision } = new WorkspaceStore(storage).create(document, original)
    const saved = await read(id)
    const before = snapshots.all(id)
    const timeline = await versions(id)
    const executions = t.mock.method(DatasourceService.prototype, "execute")
    const target = { revision, targetRevision: 0 }
    for (const targetRevision of [0, revision, 0]) {
        const result = await preview(id, "preview", { revision, targetRevision })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.headers["cache-control"], "no-store")
        const { document: layout, hasDefaults, filterCounts } = versionPreviewSchema.parse(result.json())
        assert.equal(hasDefaults, targetRevision === 0)
        const source = targetRevision === 0 ? original : saved.document
        assert.deepEqual(filterCounts, source.queries.map(({ id, filters }) => ({ id, count: filters.length })))
        assert.equal(layout.title, targetRevision === 0 ? original.title : saved.document.title)
        assert.equal(layout.components.length, targetRevision === 0 ? 3 : 1)
        assert.deepEqual(layout.queries[0]!.filters, [])
        if (targetRevision === 0) assert.match(result.body, /"width":172/)
        for (const value of [fixed, card, initial, description, fingerprint]) assert.ok(!result.body.includes(value))
        assert.doesNotMatch(result.body, /"(actions|defaultValue|bindingFingerprint|having)":/)
    }
    assert.equal(executions.mock.callCount(), 0)
    const rows = await preview(id, "query", { ...target, componentId: "table", params: { offset: 2 } })
    assert.equal(rows.statusCode, 200, rows.body)
    assert.equal(rows.headers["cache-control"], "no-store")
    const page = versionQueryPageSchema.parse(rows.json())
    assert.deepEqual(page, { rows: [], hasMore: false, versionDisplay: {
        ...target, componentId: "table", readId: page.versionDisplay.readId,
    } })
    const total = await preview(id, "query", { ...target, componentId: "total" })
    assert.equal(total.statusCode, 200, total.body)
    assert.deepEqual(total.json().rows, [{ count: 0 }])
    const chart = await preview(id, "query", { ...target, componentId: "chart" })
    assert.equal(chart.statusCode, 200, chart.body)
    assert.deepEqual(chart.json().rows, [])
    assert.equal((await preview(id, "query", { revision, targetRevision: revision, componentId: "total" })).statusCode, 404)
    assert.equal((await preview(id, "query", { revision, targetRevision: revision, componentId: "table" })).statusCode, 200)
    const [table, count, aggregate, current] = executions.mock.calls.map(({ arguments: [query] }) => query)
    assert.equal(table!.offset, 2)
    assert.deepEqual(table!.parameters, { name: fixed })
    assert.deepEqual(table!.filters.map(({ value }) => value), [initial])
    assert.deepEqual(count!.parameters, { name: fixed })
    assert.deepEqual(count!.filters.map(({ value }) => value), [card, initial])
    assert.deepEqual(aggregate!.sql, original.queries[1]!.sql)
    assert.deepEqual(current!.filters, [])
    assert.deepEqual(await read(id), saved)
    assert.deepEqual(snapshots.all(id), before)
    assert.deepEqual(await versions(id), timeline)
})

test("version layout redacts sensitive display names and free-text placeholders without changing the stored version", async (t) => {
    const { document, create, preview, read, snapshots } = await historyFixture(t)
    const hidden = {
        ...document, title: randomUUID(),
        components: [{
            ...document.components[0], title: "API key protected",
            columns: [
                { field: "name", label: "secret caption", group: "token group", hint: "private text" },
                { field: "id", hint: "private text" },
            ],
            controls: [{ id: "state", label: "token caption", field: "status", operator: "eq", valueType: "text" }],
        }, { type: "placeholder", id: "pending", title: "尚未接入", description: "private placeholder description" }],
    }
    const saved = await create({ initialDocument: hidden, document })
    const before = snapshots.all(saved.id)
    const result = await preview(saved.id, "preview", { revision: saved.revision, targetRevision: 0 })
    assert.equal(result.statusCode, 200, result.body)
    const { document: layout } = versionPreviewSchema.parse(result.json())
    assert.equal(layout.title, "已隐藏名称")
    const [table, placeholder] = layout.components
    assert.ok(table?.type === "table" && "columns" in table)
    assert.equal(table.title, "已隐藏名称")
    assert.deepEqual(table.columns, [{ field: "name", label: "已隐藏名称", group: "已隐藏名称" }])
    assert.doesNotMatch(result.body, /private text|token group/)
    assert.equal(table.controls?.[0]?.label, "已隐藏名称")
    assert.equal(placeholder?.title, "尚未接入")
    assert.ok(!result.body.includes(hidden.title))
    assert.doesNotMatch(result.body, /API key protected|secret caption|token caption|private placeholder description/)
    assert.deepEqual(snapshots.all(saved.id), before)
    assert.deepEqual(await read(saved.id), saved)
})

test("version reads reject untrusted layouts, stale baselines and historical queries outside the current scope", async (t) => {
    const { app, headers, document, create, read, update, preview } = await historyFixture(t)
    const first = await create(document)
    const limited = { ...document, queries: document.queries.map((query) => ({ ...query, fields: ["id"], sql: "SELECT id FROM records" })) }
    const saved = await update(first.id, first.revision, { document: limited })
    const target = { revision: saved.revision, targetRevision: first.revision }
    const executions = t.mock.method(DatasourceService.prototype, "execute")
    for (const route of ["preview", "query"] as const) {
        const payload = route === "query" ? { ...target, componentId: "table" } : target
        assert.equal((await preview(saved.id, route, { ...payload, document })).statusCode, 400)
        assert.equal((await preview(saved.id, route, { ...payload, targetRevision: -1 })).statusCode, 400)
        assert.equal((await preview(saved.id, route, { ...payload, targetRevision: saved.revision + 1 })).statusCode, 409)
        const stale = await preview(saved.id, route, { ...payload, revision: first.revision })
        assert.equal(stale.statusCode, 409)
        assert.equal(stale.json().code, "workspace_revision_conflict")
    }
    const datasourceId = document.queries[0]!.datasourceId
    const changed = await app.inject({
        method: "PUT", headers, url: `/api/datasources/${datasourceId}/metadata`,
        payload: { revision: 1, access: { version: 3, tables: [{ name: "records", columns: [readableField("id")] }] }, tables: [], relations: [] },
    })
    assert.equal(changed.statusCode, 200, changed.body)
    const denied = await preview(saved.id, "query", { ...target, componentId: "table" })
    assert.ok([400,403].includes(denied.statusCode), denied.body)
    assert.equal(executions.mock.callCount(), 0)
    const allowed = await preview(saved.id, "query", { ...target, targetRevision: saved.revision, componentId: "table" })
    assert.equal(allowed.statusCode, 200, allowed.body)
    assert.deepEqual(await read(saved.id), saved)
})

test("version summaries exclude documents and filter values, and only the requested workspace is visible", async (t) => {
    const { app, path, headers, document, create, update, versions } = await historyFixture(t)
    const privateFilter = randomUUID()
    const filtered = {
        ...document, title: "Filtered", queries: document.queries.map((query) => ({
            ...query, sql: "SELECT id, name, status FROM records WHERE name = :name", parameters: { name: privateFilter },
        })),
    }
    const first = await create({ initialDocument: document, document: filtered })
    const latest = await update(first.id, first.revision, { document: { ...document, title: "Current" } })
    const other = await create({ ...document, title: "Independent" })
    const url = path + "/" + first.id + "/versions"
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401)
    const missing = await app.inject({ method: "GET", url: path + "/" + randomUUID() + "/versions", headers })
    assert.equal(missing.statusCode, 404)
    const result = await versions(first.id)
    assert.equal(result.revision, latest.revision)
    assert.deepEqual(result.versions.map(({ revision, title }) => [revision, title]), [
        [latest.revision, latest.document.title], [first.revision, filtered.title], [0, document.title],
    ])
    const [current, previous, initial] = result.versions
    assert.equal(current!.updatedAt, latest.updatedAt)
    assert.ok(current!.changes.length)
    assert.equal(previous!.updatedAt, first.updatedAt)
    assert.ok(previous!.changes.length)
    assert.ok(previous!.restoreChanges.length)
    assert.equal(previous!.available, true)
    assert.equal(initial!.identical, false)
    const response = JSON.stringify(result)
    assert.ok(!response.includes(privateFilter))
    assert.ok(!response.includes(document.queries[0]!.datasourceId))
    assert.doesNotMatch(response, /"(document|queries|components|payload|filters|value)":/)
    assert.deepEqual((await versions(other.id)).versions.map(({ title }) => title), [other.document.title])
})

test("restore jumps across an abandoned redo branch atomically, remains undoable and rejects duplicate targets", async (t) => {
    const { document, create, read, put, update, versions } = await historyFixture(t)
    const first = await create({ initialDocument: document, document: { ...document, title: "First" } })
    const { id } = first
    const abandoned = await update(id, first.revision, { document: { ...document, title: "Abandoned" } })
    const back = await update(id, abandoned.revision, { history: "undo" })
    const branch = await update(id, back.revision, { document: { ...document, title: "Branch" } })
    assert.equal(branch.history?.redo, false)
    const request = { revision: branch.revision, history: "restore", targetRevision: abandoned.revision }
    assert.equal((await put(id, { ...request, targetRevision: branch.revision + 1 })).statusCode, 409)
    assert.equal((await put(id, { ...request, document })).statusCode, 400)
    assert.equal((await put(id, { revision: branch.revision, history: "restore" })).statusCode, 400)
    const attempts = await Promise.all([put(id, request), put(id, request)])
    assert.deepEqual(attempts.map((response) => response.statusCode).sort(), [200, 409])
    assert.equal(attempts.find((response) => response.statusCode === 409)!.json().code, "workspace_revision_conflict")
    const restored = await read(id)
    assert.equal(restored.revision, branch.revision + 1)
    assert.deepEqual(restored.document, abandoned.document)
    const list = (await versions(id)).versions
    assert.deepEqual(list.map(({ revision }) => revision), [5, 4, 3, 2, 1, 0])
    assert.equal(list[0]!.operation, "restore")
    assert.equal(list[0]!.restoredFrom, abandoned.revision)
    assert.equal(list.find(({ revision }) => revision === abandoned.revision)!.identical, true)
    assert.equal((await put(id, { ...request, revision: restored.revision })).statusCode, 409)
    assert.deepEqual(await read(id), restored)
    const undo = await update(id, restored.revision, { history: "undo" })
    assert.deepEqual(undo.document, branch.document)
    const redo = await update(id, undo.revision, { history: "redo" })
    assert.deepEqual(redo.document, abandoned.document)
    const preview = await update(id, redo.revision, { history: "restore", targetRevision: 0 })
    assert.deepEqual(preview.document, document)
    assert.deepEqual(preview.history, { undo: true, redo: false })
})

test("first autosave keeps the original preview once, then undo and redo restore whole documents across reads", async (t) => {
    const { document, create, read, put, update, snapshots } = await historyFixture(t)
    const firstEdit = { ...document, title: "By ID", queries: document.queries.map((query) => ({ ...query, limit: 10 })) }
    const request = { initialDocument: document, document: firstEdit }
    const key = randomUUID()
    const created = await create(request, key)
    const { id, revision } = created
    assert.deepEqual(created.history, { undo: true, redo: false })
    assert.deepEqual(await create(request, key), created)
    assert.equal(snapshots.all(id).length, 1)
    const secondEdit = { ...firstEdit, title: "Latest" }
    const saved = await update(id, revision, { document: secondEdit })
    const back = await update(id, saved.revision, { history: "undo" })
    assert.deepEqual(back.document, firstEdit)
    assert.deepEqual(back.history, { undo: true, redo: true })
    assert.deepEqual(await read(id), back)
    const original = await update(id, back.revision, { history: "undo" })
    assert.deepEqual(original.document, document)
    assert.deepEqual(original.history, { undo: false, redo: true })
    assert.equal((await put(id, { revision: original.revision, history: "undo" })).statusCode, 409)
    const same = await update(id, original.revision, { document })
    assert.deepEqual(same.history, original.history)
    const forward = await update(id, same.revision, { history: "redo" })
    assert.deepEqual(forward.document, firstEdit)
    const latest = await update(id, forward.revision, { history: "redo" })
    assert.deepEqual(latest.document, secondEdit)
    const restored = await update(id, latest.revision, { history: "undo" })
    const branch = await update(id, restored.revision, { document: { ...firstEdit, title: "New branch" } })
    assert.deepEqual(branch.history, { undo: true, redo: false })
    assert.equal((await put(id, { revision: branch.revision, history: "redo" })).statusCode, 409)
    assert.deepEqual(await read(id), branch)
})

test("history rejects anonymous, ambiguous and stale writes without consuming steps or crossing workspace boundaries", async (t) => {
    const { app, path, headers, document, create, read, put, update, snapshots } = await historyFixture(t)
    const first = await create(document)
    assert.equal(first.history, undefined)
    const { id, revision } = await update(first.id, first.revision, { document: { ...document, title: "Renamed" } })
    const other = await create({ initialDocument: document, document: { ...document, title: "Independent" } })
    const payload = { revision, history: "undo" }
    const url = path + "/" + id
    assert.equal((await app.inject({ method: "PUT", url, headers: WRITE_HEADERS, payload })).statusCode, 401)
    assert.equal((await put(id, { ...payload, document })).statusCode, 400)
    const attempts = await Promise.all([put(id, payload), put(id, payload)])
    assert.deepEqual(attempts.map((result) => result.statusCode).sort(), [200, 409])
    assert.equal(attempts.find((result) => result.statusCode === 409)!.json().code, "workspace_revision_conflict")
    const current = await read(id)
    assert.equal(current.revision, revision + 1)
    assert.deepEqual(current.document, document)
    assert.deepEqual(current.history, { undo: false, redo: true })
    assert.deepEqual(await read(other.id), other)
    assert.equal((await app.inject({ method: "DELETE", url, headers, payload: { revision: current.revision } })).statusCode, 200)
    assert.equal(snapshots.all(id).length, 0)
    assert.equal(snapshots.all(other.id).length, 1)
    assert.deepEqual((await update(other.id, other.revision, { history: "undo" })).document, document)
})

test("the latest twenty versions and the twenty active undo/redo steps are bounded independently", async (t) => {
    const { storage, create, document, update, put, preview, versions, snapshots } = await historyFixture(t)
    let saved = await create(document)
    for (let index = 1; index <= 21; index++) {
        saved = await update(saved.id, saved.revision, { document: { ...document, title: "Edit " + index } })
    }
    const active = storage.db.prepare<[string], { direction: string; revision: number }>(
        "SELECT direction, revision FROM workspace_history WHERE workspace_id = ? AND active = 1 ORDER BY revision",
    )
    const list = await versions(saved.id)
    assert.deepEqual(list.versions.map(({ revision }) => revision), Array.from({ length: 21 }, (_, index) => saved.revision - index))
    assert.equal((await put(saved.id, { revision: saved.revision, history: "restore", targetRevision: 1 })).statusCode, 409)
    const rows = snapshots.all(saved.id)
    assert.equal(rows.length, 20)
    assert.equal(active.all(saved.id).length, 20)
    for (const { payload } of rows) {
        assert.ok(!payload.includes(document.queries[0]!.datasourceId))
        assert.ok(JSON.stringify(storage.open(payload)).includes(document.queries[0]!.datasourceId))
    }
    for (let index = 20; index > 0; index--) {
        saved = await update(saved.id, saved.revision, { history: "undo" })
        assert.equal(saved.document.title, "Edit " + index)
        const steps = active.all(saved.id)
        assert.equal(steps.length, 20)
        assert.equal(steps.filter(({ direction }) => direction === "undo").length, index - 1)
        const visible = (await versions(saved.id)).versions.map(({ revision }) => revision)
        assert.deepEqual(visible, Array.from({ length: 21 }, (_, offset) => saved.revision - offset))
        const expected = new Set([...steps.map(({ revision }) => revision), ...visible.slice(1)])
        assert.equal(snapshots.all(saved.id).length, expected.size)
        if (index === 20) {
            // The oldest step is still reachable through undo, but outside the version picker.
            assert.equal(steps[0]!.revision, 2)
            const hidden = await put(saved.id, { revision: saved.revision, history: "restore", targetRevision: 2 })
            assert.equal(hidden.statusCode, 409)
            const target = { revision: saved.revision, targetRevision: 2 }
            assert.equal((await preview(saved.id, "preview", target)).statusCode, 409)
            assert.equal((await preview(saved.id, "query", { ...target, componentId: "table" })).statusCode, 409)
        }
    }
    assert.deepEqual(saved.history, { undo: false, redo: true })
    assert.equal(active.all(saved.id).length, 20)
})

test("undo cannot restore a removed source or consume its history entry", async (t) => {
    const { app, headers, document, create, read, put, preview, versions, snapshots, createSource, createSqliteFile } = await historyFixture(t)
    const oldId = document.queries[0]!.datasourceId
    const newId = await createSource(headers.cookie, "Current", createSqliteFile("current", []))
    const current = { ...document, queries: document.queries.map((query) => ({ ...query, datasourceId: newId })) }
    const initialDocument = {
        ...document,
        queries: [...document.queries, { ...current.queries[0], id: "retained" }],
        components: [...document.components, { type: "table", title: "Retained", id: "available", queryId: "retained" }],
    }
    const saved = await create({ initialDocument, document: current })
    const before = snapshots.all(saved.id)
    assert.equal(before.length, 1)
    const url = "/api/datasources/" + oldId
    assert.equal((await app.inject({ method: "DELETE", url, headers })).statusCode, 200)
    const previous = (await versions(saved.id)).versions.find(({ revision }) => revision === 0)
    assert.equal(previous?.available, false)
    const target = { revision: saved.revision, targetRevision: 0 }
    const unavailable = await preview(saved.id, "preview", target)
    assert.equal(unavailable.statusCode, 409)
    assert.ok(!unavailable.body.includes(oldId))
    for (const componentId of ["table", "available"]) {
        const blocked = await preview(saved.id, "query", { ...target, componentId })
        assert.equal(blocked.statusCode, 409, blocked.body)
        assert.equal(blocked.json().code, "workspace_history_unavailable")
    }
    const latest = await preview(saved.id, "query", { ...target, targetRevision: saved.revision, componentId: "table" })
    assert.equal(latest.statusCode, 200, latest.body)
    const restore = await put(saved.id, { revision: saved.revision, history: "restore", targetRevision: 0, confirmBindings: true })
    assert.equal(restore.statusCode, 400)
    const rejected = await put(saved.id, { revision: saved.revision, history: "undo" })
    assert.equal(rejected.statusCode, 400)
    assert.equal(rejected.json().code, "invalid_input")
    assert.equal((await app.inject({ method: "GET", url: url + "/schema", headers })).statusCode, 404)
    assert.deepEqual(await read(saved.id), saved)
    assert.deepEqual(snapshots.all(saved.id), before)
})

test("an encrypted history entry cannot be moved to another workspace at the same revision", async (t) => {
    const { storage, document, create, read, put, preview, versions, snapshots } = await historyFixture(t)
    const privateTitle = "Private original title"
    const first = await create({ initialDocument: { ...document, title: privateTitle }, document: { ...document, title: "First" } })
    const second = await create({ initialDocument: { ...document, title: "Other preview" }, document: { ...document, title: "Second" } })
    assert.equal(first.revision, second.revision)
    const entry = snapshots.get(first.id)!
    const swap = storage.db.prepare("UPDATE workspace_history SET payload = ? WHERE workspace_id = ?")
    assert.equal(swap.run(entry.payload, second.id).changes, 1)
    const list = await versions(second.id)
    assert.equal(list.versions.some((version) => version.revision === 0 && version.available), false)
    assert.ok(!JSON.stringify(list).includes(privateTitle))
    const target = { revision: second.revision, targetRevision: 0 }
    const rejectedLayout = await preview(second.id, "preview", target)
    assert.equal(rejectedLayout.statusCode, 409)
    assert.ok(!rejectedLayout.body.includes(privateTitle))
    assert.equal((await preview(second.id, "query", { ...target, componentId: "table" })).statusCode, 409)
    assert.equal((await preview(first.id, "preview", target)).json().document.title, privateTitle)
    const restore = await put(second.id, { revision: second.revision, history: "restore", targetRevision: 0 })
    assert.equal(restore.statusCode, 409)
    const rejected = await put(second.id, { revision: second.revision, history: "undo" })
    assert.equal(rejected.statusCode, 409)
    assert.equal(rejected.json().code, "workspace_history_unavailable")
    assert.deepEqual(await read(second.id), second)
    assert.deepEqual(snapshots.all(second.id), [entry])
    assert.deepEqual(await read(first.id), first)
})

test("a restored table relationship requires confirmation and is validated again on confirmation", async (t) => {
    const { storage, createSqliteFile, createSource, headers, create, put, read, update, preview } = await historyFixture(t)
    const file = createSqliteFile("related", [])
    const db = new Database(file)
    try { db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record_id INTEGER)") }
    finally { db.close() }
    const datasourceId = await createSource(headers.cookie, "Related", file)
    const application = createApplication(storage)
    const { sources } = application
    const relationId = randomUUID()
    try {
        await sources.updateMetadata(datasourceId, {
            ...(await sources.describe(datasourceId)).preferences,
            relations: [{ id: relationId, fromTable: "entries", toTable: "records", mappings: [{ from: "record_id", to: "id" }], description: "" }],
        })
        const schema = await sources.describe(datasourceId)
        const relations = getQueryRelations(schema.tables, schema.preferences.relations, "sqlite", datasourceId)
        const mapping = resolveRowsRelation(datasourceId, "sqlite", schema.tables, relations, relationId)
        assert.ok(mapping)
        const { keyField, keyType, childField, mappingFingerprint } = mapping
        const rowsFrom = { componentId: "table", relationId, keyField, keyType, childField, mappingFingerprint }
        const document = workspaceDocumentSchema.parse({ ...documentFor(datasourceId), version: 3 })
        const initialDocument = workspaceDocumentSchema.parse({
            ...document,
            queries: [...document.queries, { id: "entries", table: "entries", datasourceId, fields: ["id"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM entries" }],
            components: [...document.components, { type: "table", queryId: "entries", id: "items", title: "Entries", rowsFrom }],
            // A linked table stays with its parent, including across preview, undo and restore.
            layout: { id: "root", type: "container", direction: "vertical", children: [
                { id: "related", type: "panel", mode: "group", title: "关联数据",
                    children: [{ type: "component", componentId: "table", weight: 3.5 }] },
            ] },
        })
        const saved = await create({ document, initialDocument })
        const target = { revision: saved.revision, targetRevision: 0 }
        const layout = await preview(saved.id, "preview", target)
        assert.equal(layout.statusCode, 200, layout.body)
        assert.ok(!layout.body.includes(mappingFingerprint))
        const projected = versionPreviewSchema.parse(layout.json()).document
        assert.equal(projected.components.length, 2)
        assert.deepEqual(projected.layout, initialDocument.layout)
        const child = await preview(saved.id, "query", { ...target, componentId: "items", params: { parent: { key: 1 } } })
        assert.equal(child.statusCode, 200, child.body)
        const page = versionQueryPageSchema.parse(child.json())
        assert.deepEqual(page, { rows: [], hasMore: false, versionDisplay: {
            ...target, componentId: "items", readId: page.versionDisplay.readId,
        } })
        assert.deepEqual(await read(saved.id), saved)
        const request = { revision: saved.revision, history: "undo" }
        const review = await put(saved.id, request)
        assert.equal(review.statusCode, 409)
        assert.equal(review.json().code, "workspace_history_review")
        assert.deepEqual(await read(saved.id), saved)
        const restored = await update(saved.id, saved.revision, { history: "undo", confirmBindings: true })
        assert.deepEqual(restored.document, initialDocument)
        assert.equal((await put(saved.id, { ...request, confirmBindings: true })).json().code, "workspace_revision_conflict")
        assert.deepEqual(await read(saved.id), restored)
        const jump = { history: "restore", targetRevision: saved.revision }
        const pending = await put(saved.id, { revision: restored.revision, ...jump })
        assert.equal(pending.statusCode, 409)
        assert.equal(pending.json().code, "workspace_history_review")
        assert.deepEqual(await read(saved.id), restored)
        const confirmed = await update(saved.id, restored.revision, { ...jump, confirmBindings: true })
        assert.deepEqual(confirmed.document, document)
    } finally { await application.close() }
})
