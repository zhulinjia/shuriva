import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { onNextSqliteProcess } from "./fixtures/sqlite-process.js"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import {
    databasePreviewSchema, databaseStatusSchema, grantResultSchema, statementResultSchema,
    type DatabasePreview, type WriteGrant,
} from "../../shared/schemas/database.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { createFixture, documentFor, tablePreview, WRITE_HEADERS } from "./fixture.js"

const update = "UPDATE records SET name='approved' WHERE id=1"
const permissions: WriteGrant = { operations: ["update"], columns: ["name"], maxRows: 1 }
const all: WriteGrant = { operations: ["insert", "update", "delete"], columns: ["name", "status"], maxRows: 3 }

function receipt({ executionId, token }: DatabasePreview) {
    return { executionId, token }
}

function approve(preview: DatabasePreview) {
    return { ...receipt(preview), confirmed: true, ...(preview.highRisk && { tableConfirmation: preview.table }) }
}

type Response = { statusCode: number; body: string }
function denied(response: Response) {
    assert.ok([400, 401, 403, 404, 409].includes(response.statusCode), response.body)
}

// A cancelled, stale or expired confirmation can surface a terminal status or a rejection.
function notApplied(response: Response) {
    if (response.statusCode !== 200) return denied(response)
    assert.ok(["cancelled", "expired", "failed"].includes(databaseStatusSchema.parse(JSON.parse(response.body)).state))
}

async function isolatedDatabase(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("active", ["one", "two"])
    const modify = (sql: string) => {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    modify("INSERT INTO records(name, status) VALUES ('three','disabled')")
    const datasourceId = await createSource(cookie, "restricted", path)
    const table = { datasourceId, table: "records" }
    const headers = { ...WRITE_HEADERS, cookie }
    const read = () => {
        const db = new Database(path, { readonly: true })
        try { return db.prepare("SELECT name FROM records ORDER BY id").pluck().all() } finally { db.close() }
    }
    const post = (action: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/database/" + action, headers: { ...headers, cookie: session }, payload,
    })
    const input = (sql: string) => ({ datasourceId, sql })
    const authorize = async (grant: WriteGrant | null, revision: string | null = null) => {
        const snapshot = grant && (await post("grant", table)).json().snapshot
        const response = await post("authorize", { ...table, grant, confirmed: true, revision, snapshot: snapshot ?? undefined })
        assert.equal(response.statusCode, 200, response.body)
        const permission = grantResultSchema.parse(response.json())
        assert.deepEqual(permission.grant, grant)
        if (grant) assert.ok(permission.revision)
        return permission.revision
    }
    const prepare = async (sql: string, workspace?: { id: string; revision: number }) => {
        const response = await post("prepare", { ...input(sql), workspace })
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        const preview = databasePreviewSchema.parse(response.json())
        assert.equal(preview.datasourceId, datasourceId)
        assert.equal(preview.table, table.table)
        assert.equal(preview.changes.length, preview.count)
        return preview
    }
    const status = async ({ executionId }: DatabasePreview) => {
        const response = await post("status", { executionId })
        assert.equal(response.statusCode, 200, response.body)
        return databaseStatusSchema.parse(response.json())
    }
    const execute = async (preview: DatabasePreview) => {
        const result = await post("execute", approve(preview))
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(databaseStatusSchema.parse(result.json()), {
            executionId: preview.executionId, state: "succeeded", count: preview.count,
        })
        assert.deepEqual(await status(preview), result.json())
    }
    return { app, headers, login, table, input, post, read, modify, authorize, prepare, execute, status, createSqliteFile, createSource }
}

test("disconnect before confirmation releases SQLite and leaves no pending execution", { timeout: 20000 }, async t => {
    const { post, read, authorize, prepare, status, modify } = await isolatedDatabase(t)
    await authorize(all)
    const insert = await prepare("INSERT INTO records(name,status) VALUES ('four','active')")
    t.after(onNextSqliteProcess("write", child => {
        child.prependListener("message", message => {
            if (message && typeof message === "object" && "check" in message) child.disconnect()
        })
    }))
    await post("execute", approve(insert))
    assert.equal((await status(insert)).state, "unknown")
    assert.ok(!read().includes("four"))
    modify("BEGIN EXCLUSIVE; ROLLBACK")
})

test("loss of a committed SQLite reply leaves the insert unknown and cannot replay the write", async t => {
    const { post, read, authorize, prepare, status } = await isolatedDatabase(t)
    await authorize(all)
    const insert = await prepare("INSERT INTO records(name,status) VALUES ('four','active')")
    t.after(onNextSqliteProcess("write", child => {
        child.prependListener("message", message => {
            if (message && typeof message === "object" && "result" in message) child.emit("error", new Error("Lost IPC"))
        })
    }))
    const result = await post("execute", approve(insert))
    assert.equal(result.statusCode, 200, result.body)
    assert.equal((await status(insert)).state, "unknown")
    await post("execute", approve(insert))
    assert.equal((await status(insert)).state, "unknown")
    assert.equal(read().filter(name => name === "four").length, 1)
})

test("database writes require an explicit source/table grant and cannot run through inspection or workspace reads", async (t) => {
    const { app, headers, table, input, post, read, authorize, createSqliteFile, createSource } = await isolatedDatabase(t)
    const permission = await post("grant", table)
    assert.equal(permission.statusCode, 200, permission.body)
    const { snapshot, editor, ...ungranted } = grantResultSchema.parse(permission.json())
    assert.ok(snapshot)
    assert.ok(editor?.columns.length)
    assert.deepEqual(ungranted, { status: "none", grant: null, revision: null })
    denied(await post("prepare", input(update)))
    const request = { ...table, grant: permissions, revision: null, snapshot }
    denied(await post("authorize", request))
    denied(await post("authorize", { ...request, confirmed: true }, ""))
    denied(await app.inject({
        method: "POST", url: "/api/database/authorize", headers: { cookie: headers.cookie },
        payload: { ...request, confirmed: true },
    }))
    await authorize(permissions)
    denied(await post("authorize", { ...request, confirmed: true, grant: all }))
    const inspect = await post("inspect", input(update))
    assert.equal(inspect.statusCode, 200, inspect.body)
    assert.deepEqual(statementResultSchema.parse(inspect.json()), { kind: "mutation", table: "records", operation: "update" })
    const readOnly = await post("inspect", input("SELECT name FROM records"))
    assert.equal(statementResultSchema.parse(readOnly.json()).kind, "query")
    denied(await post("execute", { ...input(update), confirmed: true }))
    denied(await post("prepare", { ...input(update), confirmed: true }))
    denied(await app.inject({
        method: "POST", url: "/api/workspaces/preview", headers,
        payload: tablePreview({ ...documentFor(table.datasourceId).queries[0]!, sql: update }),
    }))
    const other = await createSource(headers.cookie, "other", createSqliteFile("active", ["other"]))
    denied(await post("prepare", { datasourceId: other, sql: update }))
    for (const sql of [
        "SELECT id FROM records", "INSERT INTO records(name) VALUES('unapproved')", "DELETE FROM records WHERE id=1",
        "UPDATE records SET status='changed' WHERE id=1", "UPDATE records SET name='all'",
        "UPDATE records SET id=4 WHERE id=1", "UPDATE records SET name='a' WHERE id=1 OR id=2",
        "UPDATE records SET name='a' WHERE id IN (SELECT id FROM records)", update + "; DELETE FROM records",
        "UPDATE main.records SET name='a' WHERE id=1", "DROP TABLE records",
    ]) denied(await post("prepare", input(sql)))
    assert.deepEqual(read(), ["one", "two", "three"])
})

test("preflight is read-only, a receipt cannot switch sessions or change the approved operation", async (t) => {
    const { authorize, prepare, post, login, read, status, execute } = await isolatedDatabase(t)
    await authorize(permissions)
    const preview = await prepare(update)
    assert.equal(preview.operation, "update")
    assert.equal(preview.count, 1)
    assert.equal(preview.changes[0]!.before?.name, "one")
    assert.equal(preview.changes[0]!.after?.name, "approved")
    assert.equal(preview.highRisk, false)
    assert.equal((await status(preview)).state, "pending")
    const other = await login()
    denied(await post("execute", approve(preview), other))
    denied(await post("cancel", receipt(preview), other))
    denied(await post("status", { executionId: preview.executionId }, other))
    for (const payload of [
        receipt(preview), { ...approve(preview), confirmed: false }, { ...approve(preview), token: randomUUID() },
        { ...approve(preview), executionId: randomUUID() }, { ...approve(preview), sql: "DELETE FROM records" },
        { ...approve(preview), datasourceId: randomUUID() },
    ]) denied(await post("execute", payload))
    assert.deepEqual(read(), ["one", "two", "three"])
    await execute(preview)
    assert.deepEqual(read(), ["approved", "two", "three"])
    const pending = await prepare("UPDATE records SET name='never' WHERE id=2")
    const cancelled = await post("cancel", receipt(pending))
    assert.equal(cancelled.statusCode, 200, cancelled.body)
    assert.equal((await status(pending)).state, "cancelled")
    notApplied(await post("execute", approve(pending)))
    assert.deepEqual(read(), ["approved", "two", "three"])
})

test("INSERT and DELETE enforce row scope, cap and exact batch confirmation even on duplicate submissions", async (t) => {
    const { authorize, prepare, post, input, read, status, execute } = await isolatedDatabase(t)
    await authorize({ ...all, scope: { field: "status", value: "active" }, maxRows: 2 })
    for (const sql of [
        "INSERT INTO records(name,status) VALUES ('wrong','disabled')", "INSERT INTO records(name) VALUES ('missing')",
        "INSERT INTO records(name,status) VALUES ('a','active'),('b','active'),('c','active')",
        "UPDATE records SET status='disabled' WHERE id=1", "DELETE FROM records WHERE id=3",
    ]) denied(await post("prepare", input(sql)))
    const insert = await prepare("INSERT INTO records(name,status) VALUES ('four','active'),('five','active')")
    assert.equal(insert.count, 2)
    assert.equal(insert.operation, "insert")
    assert.equal(insert.highRisk, true)
    assert.deepEqual(insert.changes.map(row => [row.before, row.after?.name]), [[null, "four"], [null, "five"]])
    denied(await post("execute", { ...receipt(insert), confirmed: true }))
    denied(await post("execute", { ...approve(insert), tableConfirmation: "different" }))
    assert.deepEqual(read(), ["one", "two", "three"])
    const results = await Promise.all([post("execute", approve(insert)), post("execute", approve(insert))])
    assert.ok(results.some(result => result.statusCode === 200 && result.json().state === "succeeded"))
    for (const result of results) if (result.statusCode !== 200) denied(result)
    assert.equal((await status(insert)).state, "succeeded")
    const replay = await post("execute", approve(insert))
    if (replay.statusCode === 200) assert.equal(databaseStatusSchema.parse(replay.json()).state, "succeeded")
    else denied(replay)
    assert.deepEqual(read(), ["one", "two", "three", "four", "five"])
    denied(await post("prepare", input("DELETE FROM records")))
    const remove = await prepare("DELETE FROM records WHERE id IN (2,3,4)")
    assert.equal(remove.operation, "delete")
    assert.equal(remove.highRisk, true)
    assert.deepEqual(remove.changes.map(row => [row.before?.name, row.after]), [["two", null], ["four", null]])
    await execute(remove)
    assert.deepEqual(read(), ["one", "three", "five"])
    const remaining = await prepare("DELETE FROM records")
    assert.equal(remaining.highRisk, true)
    await execute(remaining)
    assert.deepEqual(read(), ["three"])
})

test("a new grant revision, changed target snapshot or expired approval cannot write", async (t) => {
    const { authorize, prepare, post, read, modify } = await isolatedDatabase(t)
    const revision = await authorize(permissions)
    const obsolete = await prepare(update)
    const replacement = await authorize(all, revision)
    notApplied(await post("execute", approve(obsolete)))
    const revoked = await prepare(update)
    const cleared = await authorize(null, replacement)
    notApplied(await post("execute", approve(revoked)))
    await authorize(all, cleared)
    notApplied(await post("execute", approve(revoked)))
    const changed = await prepare(update)
    modify("UPDATE records SET name='changed' WHERE id=1")
    notApplied(await post("execute", approve(changed)))
    const swapped = await prepare("DELETE FROM records WHERE status='active'")
    modify("UPDATE records SET status='disabled' WHERE id=2; UPDATE records SET status='active' WHERE id=3")
    notApplied(await post("execute", approve(swapped)))
    const expired = await prepare(update)
    const clock = t.mock.method(Date, "now", () => expired.expiresAt + 1000)
    try {
        notApplied(await post("execute", approve(expired)))
    } finally {
        clock.mock.restore()
    }
    assert.deepEqual(read(), ["changed", "two", "three"])
})

test("a saved workspace revision is part of the confirmation and later edits invalidate it", async (t) => {
    const { app, headers, authorize, prepare, post, table, read } = await isolatedDatabase(t)
    await authorize(permissions)
    const document = { ...documentFor(table.datasourceId), version: 2 }
    const create = await app.inject({
        method: "POST", url: "/api/workspaces", headers: { ...headers, "idempotency-key": randomUUID() }, payload: document,
    })
    assert.equal(create.statusCode, 201, create.body)
    const { id, revision } = workspaceResponseSchema.parse(create.json())
    const preview = await prepare(update, { id, revision })
    const edit = await app.inject({
        method: "PUT", url: "/api/workspaces/" + id, headers,
        payload: { revision, document: { ...document, title: "Changed" } },
    })
    assert.equal(edit.statusCode, 200, edit.body)
    notApplied(await post("execute", approve(preview)))
    assert.deepEqual(read(), ["one", "two", "three"])
})

test("recycling and restoring invalidate outstanding confirmations even with the same document", async t => {
    const { app, headers, authorize, prepare, post, table, read } = await isolatedDatabase(t)
    await authorize(permissions)
    const create = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: documentFor(table.datasourceId) })
    const { id, revision } = workspaceResponseSchema.parse(create.json())
    const beforeTrash = await prepare(update, { id, revision })
    const beforeRestore = await prepare(update, { id, revision })
    const manage = (action: string, organizationRevision: number) => app.inject({
        method: "POST", url: "/api/workspaces/" + id + "/manage", headers,
        payload: { action, organizationRevision, revision: revision + organizationRevision },
    })
    assert.equal((await manage("trash", 0)).statusCode, 200)
    notApplied(await post("execute", approve(beforeTrash)))
    assert.equal((await manage("restore", 1)).statusCode, 200)
    notApplied(await post("execute", approve(beforeRestore)))
    assert.deepEqual(read(), ["one", "two", "three"])
})

test("a constraint failure rolls back the entire batch and indirect writes cannot escape the approved table", async (t) => {
    const { authorize, prepare, post, read, modify, input } = await isolatedDatabase(t)
    modify("CREATE UNIQUE INDEX by_name ON records(name)")
    await authorize(all)
    const preview = await prepare("INSERT INTO records(name) VALUES ('four'),('one')")
    notApplied(await post("execute", approve(preview)))
    assert.deepEqual(read(), ["one", "two", "three"])
    modify(`
        CREATE TABLE dependents(owner TEXT REFERENCES records(name) ON UPDATE CASCADE ON DELETE SET NULL);
        INSERT INTO dependents VALUES ('one');
    `)
    denied(await post("prepare", input(update)))
    denied(await post("prepare", input("DELETE FROM records WHERE id=1")))
    modify("CREATE TRIGGER write_other AFTER INSERT ON records BEGIN INSERT INTO dependents VALUES (NEW.name); END")
    denied(await post("prepare", input("INSERT INTO records(name) VALUES ('another')")))
    assert.deepEqual(read(), ["one", "two", "three"])
})

test("a change that exceeds the preview cell limit cannot receive a ticket", async (t) => {
    const { authorize, post, read, modify, input } = await isolatedDatabase(t)
    await authorize(permissions)
    modify("UPDATE records SET name=printf('%04001d',1) WHERE id=1")
    const response = await post("prepare", input(update))
    assert.equal(response.statusCode, 400)
    assert.equal(response.json().token, undefined)
    assert.equal(String(read()[0]).length, 4001)
})

test("a generated column added after preview prevents both execution and another preflight", async (t) => {
    const { authorize, prepare, post, read, modify, input } = await isolatedDatabase(t)
    await authorize(permissions)
    const preview = await prepare(update)
    modify("ALTER TABLE records ADD COLUMN derived TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL")
    notApplied(await post("execute", approve(preview)))
    denied(await post("prepare", input(update)))
    assert.deepEqual(read(), ["one", "two", "three"])
})

test("SQLite NOCASE cannot expand an exact row grant during preview or execution", async (t) => {
    const { authorize, prepare, post, read, modify, input, execute } = await isolatedDatabase(t)
    modify(`
        ALTER TABLE records ADD COLUMN tenant TEXT COLLATE NOCASE;
        UPDATE records SET tenant=CASE WHEN id=2 THEN 'STORE' ELSE 'store' END;
    `)
    await authorize({ ...all, scope: { field: "tenant", value: "store" } })
    denied(await post("prepare", input("DELETE FROM records WHERE id=2")))
    denied(await post("prepare", input("UPDATE records SET name='all' WHERE id IN (1,2)")))
    const preview = await prepare(update)
    modify("UPDATE records SET tenant='STORE' WHERE id=1")
    notApplied(await post("execute", approve(preview)))
    const allowed = await prepare("UPDATE records SET name='ok' WHERE id=3")
    await execute(allowed)
    assert.deepEqual(read(), ["one", "two", "ok"])
})
