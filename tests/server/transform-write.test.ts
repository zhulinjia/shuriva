import { scriptProposals } from "../fixtures/script-proposals.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER, transformRunResponseSchema, transformTrialResponseSchema } from "../../shared/schemas/transform-access.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { TransformStore } from "../../server/workspaces/transform-store.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const componentId = "table"
const source = "opaque marker, not a program"
const spec: TransformSpec = { version: 1, kind: "browser-js", target: "name", scope: "value", output: "text" }
const optIn = { [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL, [TRANSFORM_READ_HEADER]: "1" }

async function fixture(t: TestContext) {
    const propose = scriptProposals(t)
    const prior = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (prior === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = prior
    })
    const { app, storage, createSqliteFile, createSource, login } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "Local", createSqliteFile("Test", ["a", "b"]))
    const document = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 3 })
    const store = new WorkspaceStore(storage)
    const scripts = new TransformStore(storage)
    const { id } = store.create(document)
    const url = root + "/" + id
    const post = (path: string, payload: object, headers: Record<string, string> = {}) =>
        app.inject({ method: "POST", url: path, headers: { ...WRITE_HEADERS, cookie, ...optIn, ...headers }, payload })
    const put = (payload: object, path = url, auth = cookie) =>
        app.inject({ method: "PUT", url: path, headers: { ...WRITE_HEADERS, cookie: auth, ...optIn }, payload })
    const access = (path: string, payload: object, auth = cookie) => post(root + "/transforms/" + path, path === "trial" ? propose.withProposal(payload) : payload, { cookie: auth })
    async function read(revision: number, path = url, auth = cookie): Promise<string> {
        const response = await post(path + "/query", { componentId, revision }, { cookie: auth })
        assert.equal(response.statusCode, 200, response.body)
        const value = response.json().transformRead
        assert.ok(value)
        return value
    }
    async function apply(read: string, priorDigest: string | null = null, text = source, binding = spec) {
        const candidate = { componentId, source: text, spec: binding, confirmed: true }
        const response = await access("trial", { ...candidate, read })
        assert.equal(response.statusCode, 200, response.body)
        const { trial, digest } = transformTrialResponseSchema.parse(response.json())
        return { change: { ...candidate, action: "apply", priorDigest, trial }, key: { componentId, target: binding.target, digest } }
    }
    async function save(binding = spec) {
        const { change, key } = await apply(await read(1), null, source, binding)
        const response = await put({ revision: 1, document, transformChanges: [change] })
        assert.equal(response.statusCode, 200, response.body)
        assert.doesNotMatch(response.body, /opaque marker|trial|lease/)
        const saved = store.requireWorkspace(id)
        assert.deepEqual(response.json().document, saved.document)
        return { key, saved, change }
    }
    return { propose, app, storage, login, cookie, document, store, scripts, id, url, post, put, access, read, apply, save }
}

test("retired formula, format and rule inputs cannot alter a saved revision or its history", async t => {
    const { post, put, document, id, store } = await fixture(t)
    assert.equal((await post(root + "/display-formula", { source: "value" })).statusCode, 404)
    for (const setting of [{ format: "datetime" }, { displayPlan: { version: 1, rules: [] } }, { dictionary: [] }]) {
        const invalid = { ...document, components: [{ ...document.components[0], columns: [{ field: "name", ...setting }] }] }
        assert.equal((await post(root, invalid)).statusCode, 400)
        assert.equal((await put({ revision: 1, document: invalid })).statusCode, 400)
    }
    assert.equal((await put({ revision: 1, document, displayChanges: { version: 1, columns: [] } })).statusCode, 400)
    assert.deepEqual(store.requireWorkspace(id).document, document)
    assert.equal(store.revision(id), 1)
})

test("apply binds one current trial to one revision, session, document and private source", async (t) => {
    const { propose, access, apply, put, read, store, document, login, url, id } = await fixture(t)
    const other = await login()
    const { change, key } = await apply(await read(1))
    const payload = { revision: 1, document, transformChanges: [change] }
    for (const patch of [{ source: source + "x" }, { priorDigest: key.digest }, { trial: "x".repeat(43) }]) {
        assert.equal((await put({ ...payload, transformChanges: [{ ...change, ...patch }] })).statusCode, 409)
    }
    assert.equal((await put({ ...payload, transformChanges: [change, change] })).statusCode, 400)
    assert.equal((await put({ ...payload, document: { ...document, title: "unrelated edit" } })).statusCode, 409)
    assert.equal((await put(payload, url, other)).statusCode, 409)
    assert.equal(store.revision(id), 1)
    assert.deepEqual(propose.committed, [])
    const replies = await Promise.all([put(payload), put(payload)])
    assert.deepEqual(propose.committed, [spec.target])
    assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 409])
    assert.equal(store.revision(id), 2)
    const settings = { workspaceId: id, revision: 2, ...key }
    assert.equal((await access("source", { ...settings, revision: 1 })).statusCode, 409)
    assert.equal((await access("source", { ...settings, digest: "a".repeat(43) })).statusCode, 409)
    const response = await access("source", settings, other)
    assert.deepEqual(response.json(), { source })
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal((await access("run", { ...key, read: await read(2, url, other) }, other)).statusCode, 403)
    assert.equal((await access("run", { ...key, read: await read(2) })).statusCode, 200)
})

test("100 independent trials commit as one revision with exact raw inputs, renew together and roll back together", async t => {
    const { store, document: original, read, access, apply, put, storage } = await fixture(t)
    const fields = Array.from({ length: 100 }, (_, i) => "f" + i)
    const sql = "SELECT " + fields.map(name => "name AS " + name).join(", ") + " FROM records"
    const document = workspaceDocumentSchema.parse({ ...original, queries: [{ ...original.queries[0], sql, fields, identity: undefined }] })
    const { id, revision } = store.create(document)
    const path = root + "/" + id
    const token = await read(revision, path)
    const candidates = []
    const text = "input => String(input.f0)" + " ".repeat(750)
    for (const target of fields) {
        const inputs = target === "f0" ? ["f0"] : [target, "f0"]
        candidates.push(await apply(token, null, text, { ...spec, scope: "row", target, fields: inputs }))
    }
    const changes = candidates.map(c => c.change)
    const update = (transformChanges: object[]) => put({ revision, document, transformChanges }, path)
    const last = changes.at(-1)!
    const altered = { ...last, spec: { ...last.spec, fields: [last.spec.target, "f1"] } }
    assert.equal((await update([...changes.slice(0, -1), altered])).statusCode, 409)
    assert.equal(store.revision(id), revision)
    const count = () => storage.db.prepare("SELECT COUNT(*) AS n FROM workspace_transform_state WHERE workspace_id=?").get(id)
    assert.deepEqual(count(), { n: 0 })
    storage.db.exec("CREATE TEMP TRIGGER fail_batch BEFORE INSERT ON workspace_transform_state " +
        "WHEN (SELECT COUNT(*) FROM workspace_transform_state) = 99 BEGIN SELECT RAISE(ABORT, 'rollback'); END")
    const failed = await update(changes)
    assert.equal(failed.statusCode, 500, failed.body)
    storage.db.exec("DROP TRIGGER fail_batch")
    assert.deepEqual(count(), { n: 0 })
    assert.equal(storage.db.prepare("SELECT 1 FROM workspace_transform_sources WHERE workspace_id=?").get(id), undefined)
    assert.equal(store.revision(id), revision)
    const saved = await update(changes)
    assert.equal(saved.statusCode, 200, saved.body)
    assert.equal(saved.json().revision, revision + 1)
    assert.deepEqual(count(), { n: 100 })
    assert.equal(saved.json().document.components[0].transforms.length, 100)
    assert.doesNotMatch(saved.body, /String\(input|trial|lease/)
    const confirmed = await read(revision + 1, path)
    const leases: string[] = []
    for (const { key, change } of candidates) {
        const run = await access("run", { ...key, read: confirmed })
        assert.equal(run.statusCode, 200, run.body)
        assert.deepEqual(run.json().fields, change.spec.fields)
        leases.push(run.json().lease)
    }
    assert.equal((await access("renew", { leases })).statusCode, 200)
    const pause = { ...candidates.at(-1)!.key, revision: revision + 1, workspaceId: id }
    assert.equal((await access("pause", pause)).statusCode, 200)
    assert.equal((await access("renew", { leases })).statusCode, 409)
    assert.equal((await access("renew", { leases: leases.slice(0, -1) })).statusCode, 200)
    const first = candidates[0]!
    const second = candidates[1]!
    const remove = { action: "remove", ...first.key }
    const replace = (read: string) => apply(read, second.key.digest, "input => input.f0", second.change.spec)
    const beforePause = await replace(confirmed)
    const mixed = (change: object) => put({ revision: revision + 1, document: saved.json().document,
        transformChanges: [remove, change] }, path)
    assert.equal((await mixed(first.change)).statusCode, 400)
    assert.equal((await access("pause", { ...second.key, workspaceId: id, revision: revision + 1 })).statusCode, 200)
    assert.equal((await mixed(beforePause.change)).statusCode, 409)
    assert.deepEqual(count(), { n: 100 })
    const fresh = await replace(await read(revision + 1, path))
    const changed = await mixed(fresh.change)
    assert.equal(changed.statusCode, 200, changed.body)
    assert.equal(changed.json().revision, revision + 2)
    assert.deepEqual(count(), { n: 99 })
    const next = await read(revision + 2, path)
    assert.equal((await access("run", { ...first.key, read: next })).statusCode, 409)
    assert.deepEqual((await access("run", { ...fresh.key, read: next })).json().fields, ["f1", "f0"])
})

for (const scope of ["row", "page"] as const) {
    test(scope + " scripts follow field edits on ordinary PUT without another trial or confirmation", async (t) => {
        const { access, save, read, put, url, login } = await fixture(t)
        const { key, saved } = await save({ ...spec, scope })
        const table = saved.document.components[0]
        const query = saved.document.queries[0]!
        assert.ok(table?.type === "table" && "transforms" in table && table.transforms?.[0])
        assert.ok(!("inputs" in table.transforms[0]))
        let revision = saved.revision
        let token = await read(revision)
        const run = async (expected: string[]) => {
            const response = await access("run", { ...key, read: token })
            assert.equal(response.statusCode, 200, response.body)
            const result = transformRunResponseSchema.parse(response.json())
            assert.equal(result.source, source)
            assert.deepEqual(result.fields, expected)
            return result.lease
        }
        let lease = await run(["name", "id", "status"])
        const edit = async (fields: string[], expected: string[], hidden = false) => {
            const component = hidden ? { ...table, columns: [{ field: "status", hidden: true }] } : table
            const document = { ...saved.document, queries: [{ ...query, fields, sql: "SELECT " + fields.join(", ") + " FROM records", identity: fields.includes("id") ? "id" : undefined }], components: [component] }
            const updated = await put({ revision, document })
            assert.equal(updated.statusCode, 200, updated.body)
            revision++
            assert.equal(updated.json().revision, revision)
            assert.deepEqual(updated.json().document.components[0].transforms, table.transforms)
            assert.equal((await access("run", { ...key, read: token })).statusCode, 409)
            assert.equal((await access("renew", { leases: [lease] })).statusCode, 409)
            token = await read(revision)
            lease = await run(expected)
        }
        await edit(["name"], ["name"])
        await edit(["status", "name", "id"], ["name", "status", "id"])
        await edit(query.fields, ["name", "id", "status"])
        await edit(query.fields, ["name", "id"], true)
        await edit(query.fields, ["name", "id", "status"])
        const other = await login()
        assert.equal((await access("run", { ...key, read: await read(revision, url, other) }, other)).statusCode, 403)
    })
}

test("a first save replays the committed descriptor without plaintext or extra activation", async (t) => {
    const { access, apply, post, store, document, read, storage, login, put } = await fixture(t)
    const draft = await post(root + "/preview", { document, componentId })
    const { change, key } = await apply(draft.json().transformRead)
    const input = { document, initialDocument: document, transformChanges: [change] }
    const headers = { "idempotency-key": randomUUID() }
    const first = await post(root, input, headers)
    assert.equal(first.statusCode, 201, first.body)
    const saved = store.requireWorkspace(first.json().id)
    const url = root + "/" + saved.id
    assert.notDeepEqual(saved.document, document)
    assert.deepEqual(first.json().document, saved.document)
    assert.equal((await post(root, input)).statusCode, 409)
    assert.equal((await post(root, { ...input, initialDocument: saved.document }, headers)).statusCode, 400)
    const other = await login()
    const replay = await post(root, input, { ...headers, cookie: other })
    assert.equal(replay.statusCode, 201, replay.body)
    assert.deepEqual(replay.json(), first.json())
    assert.equal((await access("run", { ...key, read: await read(1, url, other) }, other)).statusCode, 403)
    assert.equal((await access("run", { ...key, read: await read(1, url) })).statusCode, 200)
    for (const table of ["create_receipts", "workspaces", "workspace_history", "workspace_transform_sources"]) {
        const rows = storage.db.prepare("SELECT * FROM " + table).all()
        assert.ok(rows.length)
        assert.doesNotMatch(JSON.stringify(rows), /opaque marker/)
    }
    assert.equal((await put({ revision: 1, document: { ...saved.document, title: "updated" } }, url)).statusCode, 200)
    assert.equal((await post(root, input, headers)).statusCode, 409)
})

test("a failed receipt insert rolls back activation without consuming the retriable trial", async (t) => {
    const { apply, post, document, storage } = await fixture(t)
    const draft = await post(root + "/preview", { document, componentId })
    const { change } = await apply(draft.json().transformRead)
    const payload = { document, transformChanges: [change] }
    const headers = { "idempotency-key": randomUUID() }
    storage.db.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON create_receipts BEGIN SELECT RAISE(ABORT, 'test'); END")
    const failed = await post(root, payload, headers)
    assert.equal(failed.statusCode, 500, failed.body)
    storage.db.exec("DROP TRIGGER fail_receipt")
    assert.equal(storage.db.prepare("SELECT 1 FROM workspace_transform_state").get(), undefined)
    assert.equal(storage.db.prepare("SELECT 1 FROM workspace_transform_sources").get(), undefined)
    const retried = await post(root, payload, headers)
    assert.equal(retried.statusCode, 201, retried.body)
})

test("concurrent pause invalidates a pending save and explicit same-content activation needs no revision", async (t) => {
    const { access, apply, save, read, store, put, id, scripts } = await fixture(t)
    const { key, saved } = await save()
    const page = await read(2)
    const input = { ...key, workspaceId: id, revision: 2 }
    const before = await access("run", { ...key, read: page })
    const stale = await apply(page, key.digest, source + "new")
    const describe = DatasourceService.prototype.describe
    let once = true
    const delay = t.mock.method(DatasourceService.prototype, "describe", async function (this: DatasourceService, ...args: Parameters<typeof describe>) {
        if (once) {
            once = false
            assert.equal((await access("pause", input)).statusCode, 200)
        }
        return describe.apply(this, args)
    })
    const payload = { revision: 2, document: saved.document }
    assert.equal((await put({ ...payload, transformChanges: [stale.change] })).statusCode, 409)
    delay.mock.restore()
    assert.equal((await access("run", { ...key, read: await read(2), confirmed: true })).json().code, "workspace_transform_paused")
    const bindingId = saved.document.components[0]
    assert.ok(bindingId && "transforms" in bindingId && bindingId.transforms?.[0])
    const epoch = scripts.state(id, bindingId.transforms[0].id)?.epoch
    const same = await apply(await read(2), key.digest)
    const resumed = await put({ ...payload, transformChanges: [same.change] })
    assert.equal(resumed.statusCode, 200, resumed.body)
    assert.equal(store.revision(id), 2)
    assert.notEqual(scripts.state(id, bindingId.transforms[0].id)?.epoch, epoch)
    assert.equal((await access("renew", { leases: [before.json().lease] })).statusCode, 409)
    assert.equal((await access("run", { ...key, read: await read(2) })).statusCode, 200)
    assert.equal((await put({ ...payload, transformChanges: [same.change] })).statusCode, 409)
})

test("only the count response is available to a count script, without the underlying rows", async t => {
    const { document, read, store, put, post, access } = await fixture(t)
    const count = workspaceDocumentSchema.parse({ ...document, components: [{ id: componentId, title: "Total",
        type: "count", queryId: document.queries[0]!.id }] })
    const { id, revision } = store.create(count)
    const path = root + "/" + id
    const token = await read(revision, path)
    const target = "count"
    const trial = (fields: string[]) => access("trial", { read: token, componentId, source, confirmed: true,
        spec: { ...spec, target, scope: "row", fields } })
    assert.equal((await trial([target, "name"])).statusCode, 400)
    const allowed = await trial([target])
    assert.equal(allowed.statusCode, 200, allowed.body)
    const change = { action: "apply", componentId, source, confirmed: true, priorDigest: null, trial: allowed.json().trial,
        spec: { ...spec, target, scope: "row", fields: [target] } }
    const updated = await put({ revision, document: count, transformChanges: [change] }, path)
    assert.equal(updated.statusCode, 200, updated.body)
    const grant = await access("run", { componentId, target, digest: allowed.json().digest, read: await read(revision + 1, path) })
    assert.equal(grant.statusCode, 200, grant.body)
    assert.deepEqual(grant.json().fields, [target])
    const old = { ...document, components: [{ ...document.components[0], columns: [{ field: "name", displayPlan: {} }] }] }
    assert.equal((await post(root, old)).statusCode, 400)
})

test("a second device granting an active script and ordinary undo preserve both devices' approvals", async (t) => {
    const { access, save, read, store, id, login, put, url } = await fixture(t)
    const { key, saved } = await save()
    const first = await access("run", { ...key, read: await read(2) })
    const other = await login()
    const input = { read: await read(2, url, other), componentId, spec, source, confirmed: true }
    const { trial } = transformTrialResponseSchema.parse((await access("trial", input, other)).json())
    const change = { action: "apply", componentId, spec, source, confirmed: true, priorDigest: key.digest, trial }
    const grant = await put({ revision: 2, document: saved.document, transformChanges: [change] }, url, other)
    assert.equal(grant.statusCode, 200, grant.body)
    assert.equal(store.revision(id), 2)
    assert.equal((await access("renew", { leases: [first.json().lease] })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: await read(2, url, other) }, other)).statusCode, 200)
    assert.equal((await put({ revision: 2, document: { ...saved.document, title: "updated" } })).statusCode, 200)
    assert.equal((await put({ revision: 3, history: "undo" })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: await read(4) })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: await read(4, url, other) }, other)).statusCode, 200)
})

test("replacement is summarized without code and sealed bytes survive only while referenced", async (t) => {
    const { access, save, apply, read, store, scripts, id, put, storage, app, url, cookie } = await fixture(t)
    const { key, saved } = await save()
    const old = saved.document.components[0]
    assert.ok(old && "transforms" in old && old.transforms?.[0])
    const before = old.transforms[0]
    const next = await apply(await read(2), key.digest, source + "-replacement")
    const replaced = await put({ revision: 2, document: saved.document, transformChanges: [next.change] })
    assert.equal(replaced.statusCode, 200, replaced.body)
    assert.equal(replaced.json().document.components[0].transforms[0].id, before.id)
    assert.equal(scripts.source(id, before), source)
    const active = await access("run", { ...next.key, read: await read(3) })
    assert.equal(active.json().source, source + "-replacement")
    const removed = await put({ revision: 3, document: replaced.json().document, transformChanges: [{ action: "remove", ...next.key }] })
    assert.equal(removed.statusCode, 200, removed.body)
    assert.equal(scripts.state(id, before.id), undefined)
    const versions = await app.inject({ method: "GET", url: url + "/versions", headers: { cookie, ...optIn } })
    assert.equal(versions.statusCode, 200, versions.body)
    assert.match(versions.body, /新增了「name」的组件脚本/)
    assert.match(versions.body, /修改了「name」的组件脚本/)
    assert.match(versions.body, /移除了「name」的组件脚本/)
    assert.doesNotMatch(versions.body, /opaque marker|bindingFingerprint|digest/)
    const clean = store.requireWorkspace(id).document
    for (let revision = 4; revision < 24; revision++) {
        const reply = await put({ revision, document: { ...clean, title: "new " + revision } })
        assert.equal(reply.statusCode, 200, reply.body)
    }
    assert.equal(storage.db.prepare("SELECT 1 FROM workspace_transform_sources").get(), undefined)
})

test("undo, redo and history restore never inherit activation from old snapshots", async (t) => {
    const { access, save, post, put, read, url, store, id, login } = await fixture(t)
    const { key, saved } = await save()
    const other = await login()
    const removed = await put({ revision: 2, document: saved.document, transformChanges: [{ action: "remove", ...key }] })
    assert.equal(removed.statusCode, 200, removed.body)
    const undo = { revision: 3, history: "undo" }
    assert.equal((await put(undo)).json().code, "workspace_transform_review")
    assert.equal((await put({ ...undo, transformMode: "enable" })).statusCode, 409)
    assert.equal((await put({ ...undo, transformMode: "pause" })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: await read(4), confirmed: true })).json().code, "workspace_transform_paused")
    const redo = { revision: 4, history: "redo" }
    assert.equal((await put(redo)).json().code, "workspace_transform_review")
    assert.equal((await put({ ...redo, transformMode: "pause" })).statusCode, 200)
    const input = { revision: 5, targetRevision: 2 }
    const page = await post(url + "/versions/query", { ...input, componentId },
        { [VERSION_READ_HEADER]: randomUUID() })
    assert.equal(page.statusCode, 200, page.body)
    const preview = await access("run", { ...key, read: page.json().transformRead, confirmed: true })
    assert.equal(preview.json().source, source)
    assert.deepEqual(preview.json().fields, ["name"])
    const restore = { ...input, history: "restore", transformMode: "enable", transformLeases: [preview.json().lease] }
    assert.equal((await put(restore, url, other)).statusCode, 409)
    assert.equal((await put({ ...restore, targetRevision: 4 })).statusCode, 409)
    assert.equal((await put(restore)).statusCode, 200)
    assert.equal(store.revision(id), 6)
    assert.equal((await access("run", { ...key, read: await read(6) })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: await read(6, url, other) }, other)).statusCode, 403)
    assert.equal((await access("renew", { leases: restore.transformLeases })).statusCode, 409)
})

test("private lookup releases only exact values in the authorized page during trial and saved use", async t => {
    const { propose, read, access, put, document, id, storage } = await fixture(t)
    await read(1)
    const visible = [{ value: "a", label: "shown", color: "blue" as const }]
    const dictionary = [...visible, { value: "not-on-page", label: "private-label" }, { value: 1, label: "numeric-only" }]
    const candidate = { componentId, spec: { ...spec, lookup: true as const }, source: "(v,lookup) => lookup(v)?.label ?? v" }
    const proposalRef = propose(candidate, document, { id, revision: 1 }, dictionary)
    const result = await access("trial", { ...candidate, read: await read(1), confirmed: true, proposalRef })
    assert.equal(result.statusCode, 200, result.body)
    const { trial, digest, dictionary: entries } = transformTrialResponseSchema.parse(result.json())
    assert.deepEqual(entries, visible)
    const change = { ...candidate, action: "apply", confirmed: true, trial, priorDigest: null }
    const saved = await put({ revision: 1, document, transformChanges: [change] })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.doesNotMatch(saved.body, /shown|private-label|numeric-only/)
    const response = await access("run", { componentId, target: spec.target, digest, read: await read(2) })
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(transformRunResponseSchema.parse(response.json()).dictionary, visible)
    assert.doesNotMatch(JSON.stringify(storage.db.prepare("SELECT * FROM workspace_transform_sources").all()), /shown|private-label|not-on-page/)
})

test("new or changed JavaScript needs an exact AI proposal and stored scripts can be resumed unchanged", async t => {
    const { post, read, save } = await fixture(t)
    const endpoint = root + "/transforms/trial"
    const original = { spec, source, confirmed: true, componentId }
    assert.equal((await post(endpoint, { ...original, read: await read(1) })).statusCode, 409)
    await save()
    const input = { ...original, read: await read(2) }
    for (const patch of [{ source: source + "new" }, { spec: { ...spec, scope: "row" } }, { proposalRef: "b".repeat(43) }]) {
        assert.equal((await post(endpoint, { ...input, ...patch })).statusCode, 409)
    }
    const resumed = await post(endpoint, input)
    assert.equal(resumed.statusCode, 200, resumed.body)
})
