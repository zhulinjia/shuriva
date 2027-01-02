import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { recordConditions } from "../../server/datasources/sql/record-conditions.js"
import { nativeQuery } from "../fixtures/native-query.js"
import {
    databasePreviewSchema, databaseStatusSchema, grantResultSchema, type DatabasePreview, type WriteGrant,
} from "../../shared/schemas/database.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const grant: WriteGrant = { operations: ["insert", "update", "delete"], columns: ["name", "status"], maxRows: 2 }
const form = { keyField: "id", operations: grant.operations, fields: [{ field: "name", label: "姓名", required: true }] }
const update = { operation: "update", keys: [1], values: { name: "changed" } }
const insert = { operation: "insert", keys: [], values: { name: "O'Neil" } }
const remove = { operation: "delete", keys: [2], values: {} }

test("record mutations can reapply every saved SQL predicate under lock or must refuse the operation", () => {
    for (const engine of ["postgresql", "mysql", "sqlite"] as const) {
        const projection = "SELECT r.id, r.name FROM records r"
        const extract = (sql: string, parameters?: Record<string, string>) =>
            recordConditions(nativeQuery("fixture", sql, "records", ["id", "name"], { identity: "id", parameters }), engine)
        assert.deepEqual(extract(projection + " WHERE r.name = :label AND r.id IN (1,2) ORDER BY r.id", { label: "O'Neil" }), [
            { field: "name", operator: "=", values: ["O'Neil"] }, { field: "id", operator: "IN", values: [1, 2] },
        ])
        for (const sql of [
            projection + " LIMIT 1", projection + " WHERE r.id IN (SELECT id FROM archive)",
            projection + " WHERE r.name = :missing", projection + " WHERE r.id = 1 OR r.id = 3",
            "SELECT other AS id, name FROM records", "SELECT id, name FROM another_table",
            "SELECT DISTINCT id, name FROM records", "SELECT id, name FROM records GROUP BY id, name",
        ]) assert.throws(() => extract(sql), { code: "forbidden" })
    }
})
type Response = { statusCode: number; body: string }

function denied(response: Response) {
    assert.ok([400, 401, 403, 404, 409].includes(response.statusCode), response.body)
    assert.doesNotMatch(response.body, /first-row|second-row|other-row/)
}

function notApplied(response: Response) {
    if (response.statusCode !== 200) return denied(response)
    assert.ok(["cancelled", "expired", "failed"].includes(databaseStatusSchema.parse(JSON.parse(response.body)).state))
}

function receipt({ executionId, token }: DatabasePreview) {
    return { executionId, token }
}

function approval(preview: DatabasePreview) {
    return { ...receipt(preview), confirmed: true, ...(preview.highRisk && { tableConfirmation: preview.table }) }
}

async function setup(t: TestContext, operations = form.operations, names = ["first-row", "second-row"],
    updateEntry: "row" | "toolbar" | "both" = "toolbar") {
    const { app, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("active", names)
    const datasourceId = await createSource(cookie, "名单", path)
    const document = workspaceDocumentSchema.parse({
        version: 3, title: "名单",
        queries: [{
            id: "q",
            datasourceId,
            table: "records",
            fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT id, name, status FROM records",
            identity: "id",
        }],
        components: [
            { id: "list", type: "table", title: "名单", queryId: "q", form: { ...form, operations, updateEntry } },
            { id: "readonly", type: "table", title: "只读", queryId: "q" },
        ],
    })
    const saved = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const workspace = { id, revision }
    const target = { workspace, componentId: "list", datasourceId }
    const post = (action: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/database/" + action, headers: { ...headers, cookie: session }, payload,
    })
    const authorize = async (permission: WriteGrant | null = grant, source = datasourceId, revision: string | null = null) => {
        const { snapshot } = (await post("grant", { datasourceId: source, table: "records" })).json()
        const result = await post("authorize", {
            datasourceId: source, table: "records", confirmed: true, grant: permission, revision, snapshot,
        })
        assert.equal(result.statusCode, 200, result.body)
        return grantResultSchema.parse(result.json()).revision
    }
    const prepare = (input: object) => post("prepare", { ...target, ...input })
    const preview = async (input: { operation: string; keys: number[]; values: object }) => {
        const response = await prepare(input)
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        const result = databasePreviewSchema.parse(response.json())
        assert.equal(result.operation, input.operation)
        assert.equal(result.datasourceId, datasourceId)
        assert.equal(result.table, "records")
        assert.equal(result.count, 1)
        assert.equal(result.changes.length, 1)
        return result
    }
    const execute = async (ticket: DatabasePreview) => {
        const response = await post("execute", approval(ticket))
        assert.equal(response.statusCode, 200, response.body)
        assert.deepEqual(databaseStatusSchema.parse(response.json()), {
            executionId: ticket.executionId, state: "succeeded", count: 1,
        })
    }
    const read = (file = path) => {
        const db = new Database(file, { readonly: true })
        try { return db.prepare("SELECT name FROM records ORDER BY id").pluck().all() } finally { db.close() }
    }
    return { app, login, headers, createSqliteFile, createSource, document, target, post, authorize, prepare, preview, execute, read, path }
}

test("a generated column outside the query prevents new form bindings, later previews and pending writes", async t => {
    const { app, headers, document, path, authorize, preview, post, prepare, read } = await setup(t, ["update"], undefined, "row")
    await authorize()
    const ticket = await preview(update)
    const db = new Database(path, { fileMustExist: true })
    try {
        db.exec("ALTER TABLE records ADD COLUMN private_derived TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL")
    } finally { db.close() }
    notApplied(await post("execute", approval(ticket)))
    denied(await prepare(update))
    const result = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    denied(result)
    assert.doesNotMatch(result.body, /private_derived/)
    assert.deepEqual(read(), ["first-row", "second-row"])
})

test("row editing never inherits a wider table grant, and rejected form replacements preserve the saved scope", async t => {
    const { app, headers, target, authorize, prepare, preview, execute, read, document } = await setup(t, ["update"], undefined, "row")
    denied(await prepare(update))
    await authorize()
    const batch = { ...update, keys: [1, 2] }
    denied(await prepare(batch))
    denied(await prepare({ ...batch, updateEntry: "both" }))
    const row = document.components[0]!
    for (const extra of [{}, { updateEntry: "unknown" }, { updateEntry: "both", keyField: "status" },
        { operations: ["insert"], updateEntry: "row" }]) {
        const invalid = { ...row, form: { ...form, ...extra } }
        const result = await app.inject({
            method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
            payload: { revision: target.workspace.revision, document: { ...document, components: [invalid] } },
        })
        assert.equal(result.statusCode, 400, result.body)
    }
    denied(await prepare(batch))
    const ticket = await preview({ ...update, keys: [2] })
    assert.deepEqual(read(), ["first-row", "second-row"])
    await execute(ticket)
    assert.deepEqual(read(), ["first-row", "changed"])
})

test("both entries retain batch confirmation but narrowing to row invalidates a pending batch", async t => {
    const { app, headers, target, authorize, prepare, document, read, post } = await setup(t, ["update"], undefined, "both")
    await authorize()
    const batch = { ...update, keys: [1, 2] }
    const ticket = databasePreviewSchema.parse((await prepare(batch)).json())
    assert.equal(ticket.count, 2)
    assert.equal(ticket.highRisk, true)
    const table = document.components[0]!
    assert.ok(table.type === "table" && table.form)
    table.form.updateEntry = "row"
    const saved = await app.inject({
        method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
        payload: { revision: target.workspace.revision, document },
    })
    assert.equal(saved.statusCode, 200, saved.body)
    notApplied(await post("execute", approval(ticket)))
    denied(await prepare({ ...batch, workspace: { id: target.workspace.id, revision: saved.json().revision } }))
    const history = (revision: number, direction: "undo" | "redo", confirmBindings?: true) => app.inject({
        method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
        payload: { revision, history: direction, confirmBindings },
    })
    let revision = saved.json().revision
    for (const direction of ["undo", "redo"] as const) {
        const review = await history(revision, direction)
        assert.equal(review.statusCode, 409, review.body)
        assert.equal(review.json().code, "workspace_history_review")
        const restored = await history(revision, direction, true)
        assert.equal(restored.statusCode, 200, restored.body)
        assert.equal(restored.json().document.components[0].form.updateEntry, direction === "undo" ? "both" : "row")
        revision = restored.json().revision
    }
    assert.deepEqual(read(), ["first-row", "second-row"])
})

test("form actions require both the saved component and explicit table, operation and column grants", async t => {
    const { target, post, authorize, prepare, read } = await setup(t, ["update"])
    denied(await post("prepare", { ...target, ...update }, ""))
    denied(await prepare(update))
    const initial = await authorize({ ...grant, operations: ["insert"] })
    denied(await prepare(update))
    const next = await authorize({ ...grant, columns: ["status"] }, target.datasourceId, initial)
    denied(await prepare(update))
    await authorize(grant, target.datasourceId, next)
    denied(await prepare(insert))
    denied(await prepare(remove))
    denied(await prepare({ ...update, componentId: "readonly" }))
    denied(await prepare({ ...update, componentId: "unknown" }))
    assert.deepEqual(read(), ["first-row", "second-row"])
})

test("saved forms reject missing required values, undeclared fields, invalid keys and request overrides", async t => {
    const { authorize, prepare, read } = await setup(t)
    await authorize()
    for (const values of [{}, { name: null }, { name: "" }, { name: "x", id: 2 }, { name: "x", status: "wrong" }]) {
        denied(await prepare({ ...insert, values }))
        denied(await prepare({ ...update, values }))
    }
    for (const keys of [[], [null], [1, 1], [1, "1"], [99], [1, 99]]) {
        denied(await prepare({ ...update, keys }))
        denied(await prepare({ ...remove, keys }))
    }
    denied(await prepare({ ...insert, keys: [1] }))
    denied(await prepare({ ...remove, values: { name: "x" } }))
    denied(await prepare({ ...update, table: "records" }))
    denied(await prepare({ ...update, keyField: "name" }))
    denied(await prepare({ ...update, sql: "SELECT id FROM records" }))
    assert.deepEqual(read(), ["first-row", "second-row"])
})

test("batch form changes require every distinct key, a sufficient grant and explicit table confirmation", async t => {
    const { authorize, prepare, target, post, read } = await setup(t)
    const limited = await authorize({ ...grant, maxRows: 1 })
    for (const action of [update, remove]) denied(await prepare({ ...action, keys: [1, 2] }))
    await authorize(grant, target.datasourceId, limited)
    for (const action of [update, remove]) {
        const before = read()
        const response = await prepare({ ...action, keys: [2, 1] })
        assert.equal(response.statusCode, 200, response.body)
        const batch = databasePreviewSchema.parse(response.json())
        assert.equal(batch.count, 2)
        assert.equal(batch.highRisk, true)
        denied(await post("execute", { ...receipt(batch), confirmed: true }))
        denied(await post("execute", { ...approval(batch), tableConfirmation: "other" }))
        assert.deepEqual(read(), before)
        const result = await post("execute", approval(batch))
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(databaseStatusSchema.parse(result.json()), {
            executionId: batch.executionId, state: "succeeded", count: 2,
        })
        assert.deepEqual(read(), action === update ? ["changed", "changed"] : [])
    }
})

test("form preview is read-only, approval is session-bound and a replay cannot duplicate the insert", async t => {
    const { authorize, preview, login, post, execute, read } = await setup(t)
    await authorize()
    const ticket = await preview(insert)
    assert.equal(ticket.changes[0]!.before, null)
    assert.equal(ticket.changes[0]!.after?.name, insert.values.name)
    denied(await post("execute", receipt(ticket)))
    denied(await post("execute", approval(ticket), await login()))
    denied(await post("execute", { ...approval(ticket), values: { name: "other" } }))
    assert.deepEqual(read(), ["first-row", "second-row"])
    await execute(ticket)
    const replay = await post("execute", approval(ticket))
    if (replay.statusCode === 200) assert.equal(databaseStatusSchema.parse(replay.json()).state, "succeeded")
    else denied(replay)
    assert.deepEqual(read(), ["first-row", "second-row", insert.values.name])
})

test("updates and deletes affect only the selected key and cancellation invalidates the preview", async t => {
    const { authorize, preview, post, execute, read } = await setup(t)
    await authorize()
    const pending = await preview(update)
    assert.equal(pending.changes[0]!.before?.name, "first-row")
    assert.equal(pending.changes[0]!.after?.name, "changed")
    assert.deepEqual(read(), ["first-row", "second-row"])
    await execute(pending)
    const deletion = await preview(remove)
    assert.equal(deletion.changes[0]!.before?.name, "second-row")
    assert.equal(deletion.changes[0]!.after, null)
    denied(await post("execute", receipt(deletion)))
    const cancellation = await post("cancel", receipt(deletion))
    assert.equal(cancellation.statusCode, 200, cancellation.body)
    notApplied(await post("execute", approval(deletion)))
    assert.deepEqual(read(), ["changed", "second-row"])
    await execute(await preview(remove))
    assert.deepEqual(read(), ["changed"])
})

test("source substitution, revoked grants and stale saved revisions cannot redirect or apply a form", async t => {
    const { app, headers, createSource, createSqliteFile, document, target, authorize, prepare, preview, post, read } = await setup(t)
    const other = createSqliteFile("active", ["other-row"])
    const source = await createSource(headers.cookie, "其他", other)
    await authorize(grant, source)
    const revision = await authorize()
    denied(await prepare({ ...update, datasourceId: source }))
    const revoked = await preview(update)
    const clear = await authorize(null, target.datasourceId, revision)
    notApplied(await post("execute", approval(revoked)))
    await authorize(grant, target.datasourceId, clear)
    const stale = await preview(update)
    const edited = await app.inject({
        method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
        payload: { revision: target.workspace.revision, document: { ...document, title: "已编辑" } },
    })
    assert.equal(edited.statusCode, 200, edited.body)
    denied(await prepare(update))
    notApplied(await post("execute", approval(stale)))
    assert.deepEqual(read(), ["first-row", "second-row"])
    assert.deepEqual(read(other), ["other-row"])
})

test("form eligibility preserves SQL literal types through the locked preview and the confirmed write", async t => {
    const { app, headers, document, target, authorize, prepare, execute, read } = await setup(t, ["update"], ["1.0", "1"])
    await authorize()
    const query = { ...document.queries[0], sql: "SELECT id, name, status FROM records WHERE name = 1" }
    const edited = await app.inject({
        method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
        payload: { revision: target.workspace.revision, document: { ...document, queries: [query] } },
    })
    assert.equal(edited.statusCode, 200, edited.body)
    const { id, revision } = edited.json<{ id: string; revision: number }>()
    const workspace = { id, revision }
    denied(await prepare({ ...update, workspace }))
    const allowed = await prepare({ ...update, workspace, keys: [2] })
    assert.equal(allowed.statusCode, 200, allowed.body)
    await execute(databasePreviewSchema.parse(allowed.json()))
    assert.deepEqual(read(), ["1.0", "changed"])
})

test("form writes respect operation and batch grants, fixed query filters and record changes after preview", async t => {
    const { app, headers, document, target, authorize, prepare, preview, post, execute, read } = await setup(t)
    const limited = await authorize({ ...grant, operations: ["update"], maxRows: 1 })
    denied(await prepare(insert))
    denied(await prepare(remove))
    denied(await prepare({ ...update, keys: [1, 2] }))
    const first = await preview(update)
    const later = await preview({ ...update, values: { name: "later" } })
    await execute(first)
    notApplied(await post("execute", approval(later)))
    assert.deepEqual(read(), ["changed", "second-row"])

    await authorize(grant, target.datasourceId, limited)
    const query = { ...document.queries[0], sql: "SELECT id, name, status FROM records r WHERE r.name = :target",
        parameters: { target: "second-row" } }
    const edited = await app.inject({
        method: "PUT", url: "/api/workspaces/" + target.workspace.id, headers,
        payload: { revision: target.workspace.revision, document: { ...document, queries: [query] } },
    })
    assert.equal(edited.statusCode, 200, edited.body)
    const { id, revision } = edited.json<{ id: string; revision: number }>()
    const workspace = { id, revision }
    denied(await prepare({ ...update, workspace }))
    denied(await prepare({ ...remove, workspace, keys: [1, 2] }))
    const allowed = await prepare({ ...remove, workspace })
    assert.equal(allowed.statusCode, 200, allowed.body)
    await execute(databasePreviewSchema.parse(allowed.json()))
    assert.deepEqual(read(), ["changed"])
})
