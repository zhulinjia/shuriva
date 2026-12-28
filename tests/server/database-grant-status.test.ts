import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { existsSync, renameSync } from "node:fs"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import {
    databasePreviewSchema, grantResultSchema, insertReviewSchema, type WriteGrant,
} from "../../shared/schemas/database.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const permission: WriteGrant = {
    operations: ["update"], columns: ["name"], maxRows: 1,
}

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile, storage } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("private-scope", ["before"])
    const datasourceId = await createSource(cookie, "orders", path)
    const table = { datasourceId, table: "records" }
    const headers = { ...WRITE_HEADERS, cookie }
    const post = (action: string, payload: object, session = cookie) => app.inject({
        method: "POST", url: "/api/database/" + action, headers: { ...headers, cookie: session }, payload,
    })
    const open = async (online = true) => {
        const response = await post("grant", table)
        assert.equal(response.statusCode, 200, response.body)
        assert.equal(response.headers["cache-control"], "no-store")
        const { snapshot, editor, ...result } = grantResultSchema.parse(response.json())
        if (online) {
            assert.ok(snapshot)
            assert.match(snapshot, /^[a-f0-9]{64}$/)
            assert.ok(editor)
            assert.ok(Number.isSafeInteger(editor.metadataRevision) && editor.metadataRevision >= 0)
            const granted = (await metadata()).access.tables.find(t => t.name === table.table)!.columns
            assert.deepEqual(editor.columns.map(({ name }) => name), granted.map(({ name }) => name))
            assert.ok(editor.columns.every(column => column.type.length > 0))
        } else {
            assert.equal(snapshot, undefined)
            assert.equal(editor, undefined)
        }
        return { snapshot, editor, result }
    }
    const current = async (online = true) => (await open(online)).result
    const request = async (grant: WriteGrant | null, revision: string | null, metadataRevision?: number) => {
        const snapshot = grant ? (await open()).snapshot : undefined
        return post("authorize", { ...table, grant, revision, metadataRevision, snapshot, confirmed: true })
    }
    const authorize = async (grant: WriteGrant | null = permission, revision: string | null = null) => {
        const response = await request(grant, revision)
        assert.equal(response.statusCode, 200, response.body)
        const result = grantResultSchema.parse(response.json())
        assert.ok(result.revision)
        return result
    }
    const prepare = () => post("prepare", { datasourceId, sql: "UPDATE records SET name='after' WHERE id=1" })
    const preview = async () => {
        const response = await prepare()
        assert.equal(response.statusCode, 200, response.body)
        const { executionId, token } = databasePreviewSchema.parse(response.json())
        return { executionId, token, confirmed: true }
    }
    const read = () => {
        const db = new Database(path, { readonly: true })
        try { return db.prepare("SELECT name FROM records ORDER BY id").pluck().all() } finally { db.close() }
    }
    const url = "/api/datasources/" + datasourceId
    const metadata = async () => (await app.inject({ url: url + "/schema", headers })).json<DatasourceSchema>().preferences
    async function revise(changes: Partial<Pick<DatasourceSchema["preferences"], "tables" | "access">>) {
        const preferences = await metadata()
        const response = await app.inject({
            method: "PUT", url: url + "/metadata", headers,
            payload: { ...preferences, ...changes },
        })
        assert.equal(response.statusCode, 200, response.body)
        const next = await metadata()
        assert.notEqual(next.revision, preferences.revision)
        return { previous: preferences.revision, latest: next.revision }
    }
    const describe = () => revise({ tables: [{ name: "records", description: "Changed description only", columns: [] }] })
    return { post, current, open, request, authorize, prepare, preview, read, describe, revise,
        path, storage, datasourceId, metadata, createSqliteFile, login,
        otherSource: () => createSource(cookie, "other", createSqliteFile("private-scope", ["before"])) }
}

test("only an active write grant is disclosed, revocation retains its revision for subsequent changes", async t => {
    const { current, request, authorize, read } = await setup(t)
    assert.deepEqual(await current(), { status: "none", grant: null, revision: null })
    const active = await authorize()
    assert.deepEqual(active, { status: "active", grant: permission, revision: active.revision })
    assert.deepEqual(await current(), active)
    const revoked = await authorize(null, active.revision)
    assert.notEqual(revoked.revision, active.revision)
    assert.deepEqual(revoked, { status: "none", grant: null, revision: revoked.revision })
    assert.deepEqual(await current(), revoked)
    for (const outdated of [active.revision, null]) {
        assert.equal((await request(permission, outdated)).statusCode, 409)
    }
    const restored = await authorize(permission, revoked.revision)
    assert.notEqual(restored.revision, revoked.revision)
    assert.deepEqual(await current(), restored)
    assert.deepEqual(read(), ["before"])
})

for (const change of ["description", "schema"] as const) {
    test(`a ${change} change redacts the stale grant and invalidates old previews until an explicit new grant`, async t => {
        const { current, post, request, authorize, prepare, preview, read, describe, path } = await setup(t)
        const initial = await authorize()
        const old = await preview()
        const older = await preview()
        if (change === "description") await describe()
        else {
            const db = new Database(path, { fileMustExist: true })
            try { db.exec("ALTER TABLE records ADD COLUMN extra TEXT") } finally { db.close() }
        }
        assert.deepEqual(await current(), { status: "stale", grant: null, revision: initial.revision })
        const denied = await prepare()
        assert.equal(denied.statusCode, 403, denied.body)
        assert.equal(denied.json().code, "database_grant_stale")
        assert.doesNotMatch(denied.body, /private-scope|before|after/)
        assert.ok([403, 409].includes((await post("execute", old)).statusCode))
        const renewed = await authorize(permission, initial.revision)
        assert.notEqual(renewed.revision, initial.revision)
        assert.deepEqual(renewed, { status: "active", grant: permission, revision: renewed.revision })
        assert.deepEqual(await current(), renewed)
        assert.equal((await request(null, initial.revision)).statusCode, 409)
        assert.ok([403, 409].includes((await post("execute", older)).statusCode))
        assert.deepEqual(read(), ["before"])
        const fresh = await post("execute", await preview())
        assert.equal(fresh.statusCode, 200, fresh.body)
        assert.equal(fresh.json().state, "succeeded")
        assert.deepEqual(read(), ["after"])
    })
}

test("offline SQL inspection locates an existing grant for revocation without exposing its contents", async t => {
    const { current, authorize, request, post, datasourceId, path, read } = await setup(t)
    const initial = await authorize()
    const offline = path + ".offline"
    renameSync(path, offline)
    const inspected = await post("inspect", { datasourceId, sql: "UPDATE records SET name='after' WHERE id=1" })
    assert.equal(inspected.statusCode, 200, inspected.body)
    assert.deepEqual(inspected.json(), { kind: "mutation", table: "records", operation: "update" })
    const unavailable = await current(false)
    assert.deepEqual(unavailable, { status: "unavailable", grant: null, revision: initial.revision })
    assert.equal(existsSync(path), false)
    const revoked = await authorize(null, unavailable.revision)
    assert.notEqual(revoked.revision, initial.revision)
    assert.deepEqual(revoked, { status: "none", grant: null, revision: revoked.revision })
    assert.deepEqual(await current(false), revoked)
    renameSync(offline, path)
    assert.deepEqual(await current(), revoked)
    assert.equal((await request(permission, initial.revision)).statusCode, 409)
    assert.deepEqual(read(), ["before"])
})

test("a stale metadata snapshot cannot replace a grant, a revoked read grant prevents renewal but not revocation", async t => {
    const { current, request, authorize, revise, read } = await setup(t)
    const { revision } = await authorize()
    const { previous, latest } = await revise({
        access: { version: 3, tables: [{ name: "records", columns: [readableField("id")] }] },
    })
    const outdated = await request(permission, revision, previous)
    assert.equal(outdated.statusCode, 409, outdated.body)
    assert.equal(outdated.json().code, "database_grant_changed")
    const vetoed = await request(permission, revision, latest)
    assert.equal(vetoed.statusCode, 403, vetoed.body)
    assert.deepEqual(await current(), { status: "stale", grant: null, revision })
    const revoked = await request(null, revision, previous)
    assert.equal(revoked.statusCode, 200, revoked.body)
    const result = grantResultSchema.parse(revoked.json())
    assert.notEqual(result.revision, revision)
    assert.deepEqual(result, { status: "none", grant: null, revision: result.revision })
    assert.deepEqual(await current(), result)
    assert.deepEqual(read(), ["before"])
})

test("a stale grant cannot review or clear an unknown insert and renewal does not revive a prior review", async t => {
    const { post, request, authorize, describe, storage, datasourceId, read } = await setup(t)
    const grant: WriteGrant = { operations: ["insert"], columns: ["name"], maxRows: 1 }
    const { revision } = await authorize(grant)
    const input = { datasourceId, sql: "INSERT INTO records(name) VALUES ('pending-row')" }
    const prepared = await post("prepare", input)
    assert.equal(prepared.statusCode, 200, prepared.body)
    const { executionId } = databasePreviewSchema.parse(prepared.json())
    const lost = storage.db.prepare("UPDATE database_approvals SET state='executing', proposal=NULL WHERE id=? AND state='pending'")
    assert.equal(lost.run(executionId).changes, 1)
    storage.db.prepare("INSERT INTO database_executors VALUES (?,?,?)").run(executionId, process.pid, "departed")
    new DatabaseLedger(storage).recover()
    const review = async () => {
        const response = await post("insert-review", input)
        assert.equal(response.statusCode, 200, response.body)
        const { reviewToken, expiresAt, table } = insertReviewSchema.parse(response.json())
        return { input, executionId, reviewToken, expiresAt, tableConfirmation: table, confirmed: true, outcome: "absent" }
    }
    const old = await review()
    const { latest } = await describe()
    for (const response of [await post("insert-review", input), await post("reconcile", old)]) {
        assert.equal(response.statusCode, 403, response.body)
        assert.equal(response.json().code, "database_grant_stale")
        assert.doesNotMatch(response.body, /reviewToken|pending-row/)
    }
    const renewed = await request(grant, revision, latest)
    assert.equal(renewed.statusCode, 200, renewed.body)
    assert.equal((await post("reconcile", old)).statusCode, 409)
    const blocked = await post("prepare", input)
    assert.equal(blocked.statusCode, 409, blocked.body)
    assert.equal(blocked.json().code, "insert_unresolved")
    const reviewed = await post("reconcile", await review())
    assert.equal(reviewed.statusCode, 200, reviewed.body)
    assert.deepEqual(reviewed.json(), { executionId, outcome: "absent" })
    assert.deepEqual(read(), ["before"])
})

for (const change of ["table structure", "SQLite file identity"]) {
    test(`a grant dialog cannot authorize after a change to ${change} at the same metadata revision`, async t => {
        const { post, open, metadata, path, datasourceId, createSqliteFile, read } = await setup(t)
        const { snapshot, editor, result } = await open()
        assert.ok(editor)
        const { metadataRevision } = editor
        assert.equal(metadataRevision, (await metadata()).revision)
        assert.equal(editor.columns.length, 3)
        const request = {
            datasourceId, table: "records", revision: result.revision, grant: permission, confirmed: true, metadataRevision,
        }
        const missing = await post("authorize", request)
        assert.equal(missing.statusCode, 400, missing.body)
        if (change === "table structure") {
            const db = new Database(path, { fileMustExist: true })
            try { db.exec("ALTER TABLE records ADD COLUMN extra TEXT") } finally { db.close() }
        } else {
            // The replacement has identical columns, path and metadata, but is a different file.
            const replacement = createSqliteFile("private-scope", ["replacement"])
            renameSync(path, path + ".original")
            renameSync(replacement, path)
        }
        assert.equal((await metadata()).revision, metadataRevision)
        const outdated = await post("authorize", { ...request, snapshot })
        assert.equal(outdated.statusCode, 409, outdated.body)
        assert.equal(outdated.json().code, "database_grant_changed")
        assert.doesNotMatch(outdated.body, /private-scope|replacement/)
        const renewed = await open()
        assert.notEqual(renewed.snapshot, snapshot)
        assert.ok(renewed.editor)
        assert.equal(renewed.editor.metadataRevision, metadataRevision)
        assert.deepEqual(renewed.editor.columns, editor.columns)
        assert.ok(!renewed.editor.columns.some(column => column.name === "extra"))
        assert.deepEqual(renewed.result, { status: "none", grant: null, revision: null })
        const approved = await post("authorize", { ...request, snapshot: renewed.snapshot })
        assert.equal(approved.statusCode, 200, approved.body)
        const saved = grantResultSchema.parse(approved.json())
        assert.deepEqual(saved, { status: "active", grant: permission, revision: saved.revision })
        assert.deepEqual(read(), [change === "table structure" ? "before" : "replacement"])
    })
}

test("an authorization snapshot is bound to the requesting session and the original datasource", async t => {
    const { post, open, current, datasourceId, login, otherSource } = await setup(t)
    const { snapshot } = await open()
    const request = { datasourceId, table: "records", revision: null, grant: permission, confirmed: true, snapshot }
    const session = await post("authorize", request, await login())
    const source = await post("authorize", { ...request, datasourceId: await otherSource() })
    for (const denied of [session, source]) {
        assert.equal(denied.statusCode, 409, denied.body)
        assert.equal(denied.json().code, "database_grant_changed")
    }
    assert.deepEqual(await current(), { status: "none", grant: null, revision: null })
})
