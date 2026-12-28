import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { test } from "node:test"
import { createApp } from "../server/app.js"
import { createApplication } from "../server/application.js"
import { prepareSources } from "../server/ai/generation-sources.js"
import { notePreviewSchema } from "../shared/schemas/note-action.js"
import { workspaceDocumentSchema } from "../shared/schemas/workspace.js"
import { testAccess } from "./fixtures/native-query.js"
import { noteFixture, reference } from "./fixtures/note-pilot.js"
import { WRITE_HEADERS } from "./server/fixture.js"

type Fixture = Awaited<ReturnType<typeof noteFixture>>
const body = (revision: number) => ({ key: 1, note: "已回访", revision, idempotencyKey: randomUUID() })
const path = (id: string) => "/api/workspaces/" + id + "/actions/" + reference.id + "/"

async function http({ storage, pilot, saved }: Fixture, enabled = true) {
    const app = await createApp(storage, enabled ? { notes: { pilot } } : {})
    const post = (url: string, payload: object, cookie = "") => app.inject({
        method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload,
    })
    const login = async () => {
        const res = await post("/api/auth/login", { username: "admin", password: "shuriva" })
        assert.equal(res.statusCode, 200)
        const header = res.headers["set-cookie"]
        assert.equal(typeof header, "string")
        return String(header).split(";")[0]!
    }
    const status = (id: string, cookie: string) => app.inject({
        method: "GET", url: "/api/action-executions/" + id, headers: { cookie },
    })
    const action = (name: string, input: object, cookie: string) => post(path(saved.id) + name, input, cookie)
    async function prepare(cookie: string) {
        const input = body(saved.revision)
        const res = await action("prepare", input, cookie)
        assert.equal(res.statusCode, 200)
        const preview = notePreviewSchema.parse(res.json())
        return { input, preview, execute: { ...input, confirmation: preview.confirmation } }
    }
    return { app, post, action, login, prepare, status }
}

test("saved actions are grant-bound, independently authorized and never dispatched from the model", async (t) => {
    const fixture = await noteFixture(t)
    const { storage, saved, pg, pilot, grant, document, grants } = fixture
    const disabled = await http(fixture, false)
    try {
        const cookie = await disabled.login()
        const reopened = await disabled.app.inject({ method: "GET", url: "/api/workspaces/" + saved.id, headers: { cookie } })
        assert.deepEqual(reopened.json().enabledActionIds, [])
        assert.equal(reopened.json().document.actions[0].id, reference.id)
        assert.equal((await disabled.action("prepare", body(saved.revision), cookie)).statusCode, 403)
        assert.equal((await disabled.post("/api/workspaces", document, cookie)).statusCode, 403)
    } finally { await disabled.app.close() }

    const services = createApplication(storage, { pilot })
    try {
        const { catalog, sources, workspaces } = services
        const query = document.queries[0]!
        const action = document.actions![0]!
        assert.ok(action.operation === "support.note.update")
        const table = document.components[0]!
        const sameName = await sources.create({ ...pg.source, name: "试点会员库" })
        const otherQuery = { ...query, datasourceId: sameName.id }
        await assert.rejects(workspaces.create({ ...document, queries: [otherQuery] }))
        grants.push({ ...grant, sourceId: sameName.id })
        await assert.rejects(workspaces.create({ ...document, queries: [otherQuery] }))
        await assert.rejects(workspaces.create({ ...document, actions: [{ ...action, keyField: "nickname" }] }))
        await assert.rejects(workspaces.create({ ...document, queries: [{ ...query, fields: ["id", "nickname"] }] }))
        for (const field of ["note", "version"]) {
            const sql = "SELECT id, nickname, note, version FROM members WHERE scope = :state AND " + field + " = '7'"
            await assert.rejects(workspaces.create({ ...document, queries: [{ ...query, sql }] }))
        }
        const invalid = (candidate: object) => assert.equal(workspaceDocumentSchema.safeParse(candidate).success, false)
        invalid({ ...document, queries: [{ ...query, distinct: true }] })
        invalid({ ...document, actions: [{ ...action, sql: "forbidden" }] })
        invalid({ ...document, queries: [{ ...query, lookup: { relationId: randomUUID(), fields: [{ field: "x", as: "other" }] } }] })
        const linked = { ...document, queries: [query, { ...query, id: "source", table: "other" }], components: [
            { ...table, rowsFrom: { componentId: "parent", relationId: randomUUID(), keyField: "id", childField: "id", keyType: "integer", mappingFingerprint: "x".repeat(43) } },
            { ...table, id: "parent", queryId: "source" },
        ] }
        assert.ok(workspaceDocumentSchema.safeParse({ ...linked, actions: [] }).success)
        invalid(linked)
        const scope = await prepareSources(sources, new Set([grant.sourceId]), new AbortController().signal, undefined, catalog)
        assert.ok(scope.actionBinding(reference, query))
        grant.revision++
        assert.throws(() => scope.assertScopeCurrent())
        await assert.rejects(workspaces.create(document))
        grant.revision--
        const restricted = await workspaces.create({ ...document, queries: [{ ...query,
            sql: "SELECT id, nickname, note, version FROM members WHERE scope = :state AND nickname = :who",
            parameters: { ...query.parameters, who: "小周" },
        }] })
        await assert.rejects(services.notes.prepare({ id: restricted.id, actionId: reference.id }, body(1),
            { session: "fixture", assertCurrent() {} }), { code: "forbidden" })
    } finally { await services.close() }

    const { app, action, login, prepare, post, status } = await http(fixture)
    try {
        const one = await login()
        const two = await login()
        const input = body(saved.revision)
        assert.equal((await action("prepare", input, "")).statusCode, 401)
        for (const extra of [{ key: "1" }, { sql: "raw" }, { table: "members" }, { field: "nickname" }, { note: " " }, { note: "a".repeat(501) }]) {
            assert.equal((await action("prepare", { ...input, ...extra }, one)).statusCode, 400)
        }
        const denied = await action("prepare", { ...input, key: 2 }, one)
        assert.equal(denied.statusCode, 403)
        assert.doesNotMatch(denied.body, /受限备注|小周|confirmation|note_writer/)
        delete pilot.reviewer
        assert.equal((await action("prepare", input, one)).statusCode, 403)
        pilot.reviewer = "local-operator"
        const beforeLogout = await prepare(one)
        assert.ok((await post("/api/auth/logout", {}, one)).statusCode < 300)
        assert.equal((await action("execute", beforeLogout.execute, one)).statusCode, 401)
        assert.equal((await action("execute", beforeLogout.execute, two)).statusCode, 409)
        const { execute, preview } = await prepare(two)
        assert.equal(preview.sourceId, grant.sourceId)
        assert.equal(preview.before, "原备注")
        assert.equal(preview.affected, 1)
        for (const extra of [{ key: 2 }, { revision: 2 }, { note: "已变造" }, { confirmation: "0".repeat(64) }]) {
            assert.equal((await action("execute", { ...execute, ...extra }, two)).statusCode, 409)
        }
        grant.canReadDiff = false
        assert.equal((await action("execute", execute, two)).statusCode, 403)
        assert.equal((await status(preview.executionId, two)).statusCode, 403)
        grant.canReadDiff = true
        grant.revision++
        assert.equal((await action("execute", execute, two)).statusCode, 403)
        grant.revision--
        assert.equal((await action("cancel", execute, two)).json().state, "cancelled")
        assert.equal((await action("execute", execute, two)).json().state, "cancelled")
        const expired = await prepare(two)
        storage.db.prepare("UPDATE note_executions SET expires_at = 1 WHERE execution_id = ?").run(expired.preview.executionId)
        assert.equal((await action("execute", expired.execute, two)).json().state, "expired")
        const blocked = await prepare(two)
        storage.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON note_audit WHEN NEW.event='dispatching' BEGIN SELECT RAISE(IGNORE); END")
        assert.equal((await action("execute", blocked.execute, two)).statusCode, 503)
        storage.db.exec("DROP TRIGGER fail_audit")
        assert.equal((await status(blocked.preview.executionId, two)).json().state, "prepared")
        assert.equal((await pg.row()).version, 7)
        assert.equal(await pg.receiptCount(), 0)
    } finally { await app.close() }
})

test("two HTTP sessions and a duplicate submit produce one committed row and a redacted audit", async (t) => {
    const fixture = await noteFixture(t)
    const { pg, storage } = fixture
    const { app, login, prepare, action, status } = await http(fixture)
    try {
        const cookies = [await login(), await login()]
        const requests = await Promise.all(cookies.map(prepare))
        const dispatch = (index: number) => action("execute", requests[index]!.execute, cookies[index]!)
        const results = await Promise.all([dispatch(0), dispatch(1), dispatch(0)])
        assert.ok(results.every((res) => [200, 409].includes(res.statusCode)))
        assert.ok(results.some((res) => res.json().state === "succeeded"))
        const winner = requests.findIndex(({ preview }) => results.some((res) => res.json().state === "succeeded" && res.json().executionId === preview.executionId))
        assert.ok(winner >= 0)
        const { preview, execute } = requests[winner]!
        const cookie = cookies[winner]!
        assert.deepEqual((await dispatch(winner)).json(), { executionId: preview.executionId, state: "succeeded" })
        assert.equal((await action("execute", { ...execute, note: "改动" }, cookie)).statusCode, 409)
        await dispatch(1 - winner)
        assert.equal((await pg.row()).version, 8)
        assert.equal((await pg.row()).note, execute.note)
        assert.equal(await pg.receiptCount(), 1)
        const audit = storage.db.prepare("SELECT * FROM note_audit").all()
        assert.equal(audit.filter((row) => (row as { affected: number }).affected === 1).length, 1)
        const serialized = JSON.stringify(audit)
        assert.doesNotMatch(serialized, /原备注|已回访|UPDATE|小林|note_writer/)
        for (const secret of [cookie, preview.confirmation, pg.writer.password, pg.verifier.password]) assert.ok(!serialized.includes(secret))
        await pg.admin.query("UPDATE public.members SET scope = 'disabled' WHERE id = 1")
        const revoked = await status(preview.executionId, cookie)
        assert.equal(revoked.statusCode, 403)
        assert.equal(revoked.body, (await status(randomUUID(), cookie)).body)
        assert.equal((await action("cancel", execute, cookie)).statusCode, 403)
        assert.equal((await dispatch(winner)).statusCode, 403)
        assert.equal(await pg.receiptCount(), 1)
    } finally { await app.close() }
})

test("process exits after COMMIT, restart locks aliases until an independent matching receipt is read", async (t) => {
    const fixture = await noteFixture(t)
    const { storage, directory, pg, saved, grant, grants, pilot, document } = fixture
    const { app, login, prepare } = await http(fixture)
    const cookie = await login()
    const { execute, preview } = await prepare(cookie)
    await app.close()
    const child = fork(new URL("./fixtures/note-crash.ts", import.meta.url), [], {
        execArgv: ["--import", "tsx"], timeout: 60_000, stdio: ["ignore", "ignore", "inherit", "ipc"],
    })
    const exited = once(child, "exit")
    child.send({ directory, grant, cookie, url: path(saved.id) + "execute", payload: execute })
    assert.deepEqual(await exited, [73, null])
    const id = preview.executionId
    const state = () => storage.db.prepare<[string], { state: string }>("SELECT state FROM note_executions WHERE execution_id = ?").get(id)?.state
    assert.equal(state(), "dispatching")
    assert.equal((await pg.row()).version, 8)
    assert.equal(await pg.receiptCount(), 1)
    const services = createApplication(storage, { pilot })
    try {
        services.recover()
        const { notes, workspaces, catalog, sources } = services
        const caller = { session: "another", assertCurrent() {} }
        assert.equal((await notes.status(id, caller)).state, "unknown")
        assert.throws(() => workspaces.remove(saved.id, saved.revision), { reason: "action_pending" })
        await assert.rejects(workspaces.update(saved.id, saved.revision, document), { reason: "action_pending" })
        const alias = await sources.create({ ...pg.source, name: "独立别名" })
        grants.push({ ...grant, sourceId: alias.id })
        const query = { ...document.queries[0]!, datasourceId: alias.id }
        const schema = await sources.describe(alias.id)
        const access = testAccess(schema.tables)
        await sources.updateMetadata(alias.id, { ...schema.preferences, access })
        const binding = catalog.notes!.bind(reference, query, schema.tables, access)
        const another = await workspaces.create({ ...document, queries: [query], actions: [binding] })
        await assert.rejects(notes.prepare({ id: another.id, actionId: reference.id },
            { ...body(another.revision), note: "不得绕过" }, caller), { reason: "action_pending" })
        grant.enabled = false
        delete grant.writer
        await assert.rejects(notes.status(id, caller), { code: "forbidden" })
        delete pilot.reviewer
        await assert.rejects(notes.reconcile(id), { code: "forbidden" })
        pilot.reviewer = "local-operator"
        await pg.admin.query("ALTER ROLE reader NOLOGIN; ALTER ROLE note_writer NOLOGIN")
        const prior = await pg.admin.query<{ digest: string }>("SELECT digest FROM shuriva.note_receipts")
        await pg.admin.query("UPDATE shuriva.note_receipts SET digest = 'mismatch'")
        assert.equal((await notes.reconcile(id)).state, "unknown")
        assert.equal(state(), "unknown")
        await pg.admin.query("UPDATE shuriva.note_receipts SET digest = $1", [prior.rows[0]!.digest])
        assert.equal((await notes.reconcile(id)).state, "succeeded")
        assert.equal(state(), "succeeded")
        const events = storage.db.prepare("SELECT event FROM note_audit WHERE actor = 'local-operator'").all()
        assert.deepEqual(events, [{ event: "unverified" }, { event: "verified" }])
        assert.equal(await pg.receiptCount(), 1)
        assert.equal((await pg.row()).version, 8)
    } finally { await services.close() }
})
