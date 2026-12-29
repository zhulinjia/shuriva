import { scriptProposals } from "../fixtures/script-proposals.js"
import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER, TRANSFORM_TTL_MS, transformRunResponseSchema, transformTrialResponseSchema } from "../../shared/schemas/transform-access.js"
import { VERSION_READ_HEADER, versionQueryResultSchema } from "../../shared/schemas/workspace-versions.js"
import { workspaceQueryResultSchema } from "../../shared/schemas/workspace-results.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { DatasourceService } from "../../server/datasources/service.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { TransformStore, transformDigest } from "../../server/workspaces/transform-store.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const source = "private opaque bytes; deliberately not JavaScript"
const spec: TransformSpec = { version: 1, kind: "browser-js", target: "name", scope: "row", output: "text" }
const candidate = { componentId: "table", source, spec, confirmed: true }
const ask = { [TRANSFORM_READ_HEADER]: "1", [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }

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
    const sourceId = await createSource(cookie, "Local", createSqliteFile("Test", ["private row", "two", "probe"]))
    const document = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 2 })
    const store = new WorkspaceStore(storage)
    const scripts = new TransformStore(storage)
    const { id } = store.create(document)
    const url = root + "/" + id
    const post = (path: string, payload: object, headers: Record<string, string> = ask, auth = cookie) =>
        app.inject({ method: "POST", url: path, headers: { ...WRITE_HEADERS, cookie: auth, ...headers }, payload })
    const access = (path: string, payload: object, auth = cookie) => post(root + "/transforms/" + path, path === "trial" ? propose.withProposal(payload) : payload, ask, auth)
    const request = { revision: 1, componentId: "table" }
    async function read(revision = 1, auth = cookie) {
        const result = await post(url + "/query", { ...request, revision }, ask, auth)
        assert.equal(result.statusCode, 200, result.body)
        const value = workspaceQueryResultSchema.parse(result.json()).transformRead
        assert.ok(value)
        return value
    }
    async function activate(input: TransformSpec = spec) {
        const response = await access("trial", { ...candidate, spec: input, read: await read() })
        assert.equal(response.statusCode, 200, response.body)
        const { digest, bindingFingerprint } = transformTrialResponseSchema.parse(response.json())
        assert.equal(digest, transformDigest(input, source))
        const binding = { ...input, id: randomUUID(), digest, bindingFingerprint }
        const bound = workspaceDocumentSchema.parse({ ...document, components: [{ ...document.components[0], transforms: [binding] }] })
        store.write(() => {
            store.update(id, 1, bound)
            scripts.put(id, binding, source)
            scripts.rotate(id, binding, false)
        })
        return { binding, bound, key: { componentId: candidate.componentId, target: spec.target, digest } }
    }
    return { app, storage, sourceId, store, scripts, login, cookie, document, id, url, post, access, request, read, activate }
}

test("a workspace copy has its own paused encrypted scripts and no original tickets", async t => {
    const { post, activate, store, scripts, id, url } = await fixture(t)
    const { binding } = await activate()
    const payload = { revision: 2, title: "副本" }
    assert.equal((await post(url + "/duplicate", payload, {})).statusCode, 409)
    const result = await post(url + "/duplicate", payload)
    assert.equal(result.statusCode, 201, result.body)
    assert.ok(!result.body.includes(source))
    const copy = result.json()
    assert.equal(copy.revision, 1)
    assert.equal(scripts.state(copy.id, binding.id)?.paused, 1)
    assert.equal(scripts.state(id, binding.id)?.paused, 0)
    assert.notEqual(scripts.state(id, binding.id)?.epoch, scripts.state(copy.id, binding.id)?.epoch)
    store.remove(id, 2)
    assert.equal(scripts.source(copy.id, binding), source)
})

test("only opted-in non-empty component row responses can attest a checked batch", async (t) => {
    const { url, request, document, post, read, access, store, id } = await fixture(t)
    const path = url + "/query"
    const modes: Record<string, string>[] = [{}, { [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }, { ...ask, "x-shuriva-page-info": "total" }]
    for (const headers of modes) {
        const reply = await post(path, request, headers)
        assert.equal(reply.statusCode, 200, reply.body)
        assert.ok(!("transformRead" in reply.json()))
    }
    assert.equal((await post(path, request, { [TRANSFORM_READ_HEADER]: "1" })).statusCode, 409)
    const empty = await post(path, { ...request, params: { offset: 20 } })
    assert.deepEqual(empty.json(), { rows: [] })
    const page = await post(path, request, { ...ask, "x-shuriva-page-info": "1" })
    assert.equal(page.json().hasMore, true)
    assert.equal(page.json().rows.length, 2)
    assert.doesNotMatch(page.body, /probe/)
    assert.notEqual(page.json().transformRead, await read())
    assert.ok(!("transformFields" in page.json()))
    for (const scope of ["value", "row", "page"]) {
        const input = { ...candidate, read: page.json().transformRead, spec: { ...spec, scope } }
        const fields = scope === "value" ? ["name"] : ["name", "id", "status"]
        const inputs = fields.map((field, i) => ({ field, slot: "v" + (i + 1) }))
        for (const patch of [{ inputs }, { inputs: inputs.slice(0, 2) }, { inputs: inputs.toReversed() }, { fields: ["id", "name"] }]) {
            const res = await access("trial", { ...input, spec: { ...input.spec, ...patch } })
            assert.equal(res.statusCode, 400)
        }
        const explicit = await access("trial", { ...input, spec: { ...input.spec, fields } })
        assert.equal(explicit.statusCode, 200, explicit.body)
        assert.deepEqual(explicit.json().fields, fields)
        const trial = await access("trial", input)
        assert.equal(trial.statusCode, 200, trial.body)
        assert.deepEqual(transformTrialResponseSchema.parse(trial.json()).fields, fields)
    }
    const raw = await post(root + "/preview", document.queries[0]!)
    assert.equal(raw.statusCode, 400)
    assert.ok(!("rows" in raw.json()) && !("transformRead" in raw.json()))
    assert.equal((await post(root + "/preview", { document, componentId: "table" })).statusCode, 200)
    const hidden = { ...document, components: [{ ...document.components[0], columns: [{ field: "status", hidden: true }] }] }
    const draft = await post(root + "/preview", { document: hidden, componentId: "table" })
    const { transformRead: token } = workspaceQueryResultSchema.parse(draft.json())
    assert.ok(!("transformFields" in draft.json()))
    assert.ok(token)
    const denied = await access("trial", { ...candidate, read: token, spec: { ...spec, target: "status" } })
    assert.equal(denied.json().code, "workspace_transform_binding")
    const forged = await access("trial", { ...candidate, read: token, fields: ["name", "status"] })
    assert.equal(forged.statusCode, 400)
    const ok = await access("trial", { ...candidate, read: token })
    assert.equal(ok.statusCode, 200, ok.body)
    assert.deepEqual(ok.json().fields, ["name", "id"])
    assert.doesNotMatch(ok.body, /private/)
    assert.equal(store.revision(id), 1)
    delete process.env.SHURIVA_BROWSER_TRANSFORMS
    assert.ok(!("transformRead" in (await post(path, request)).json()))
    assert.equal((await access("trial", { ...candidate, read: token })).json().code, "workspace_transform_disabled")
})

test("a malformed row blocks only scripts that require its missing column, without granting execution", async (t) => {
    const { access, activate, read } = await fixture(t)
    const { key } = await activate()
    const execute = DatasourceService.prototype.execute
    const driver = t.mock.method(DatasourceService.prototype, "execute", async function (
        this: DatasourceService, ...args: Parameters<typeof execute>
    ) {
        const rows = await execute.apply(this, args)
        assert.ok(rows[1] && Object.hasOwn(rows[1], "status"))
        delete rows[1].status
        return rows
    })
    const partial = await read(2)
    driver.mock.restore()
    const trial = (patch: Partial<TransformSpec>) =>
        access("trial", { ...candidate, read: partial, spec: { ...spec, ...patch } })
    for (const scope of ["row", "page"] as const) {
        const invalid = await trial({ scope })
        assert.equal(invalid.statusCode, 409)
        assert.equal(invalid.json().code, "workspace_transform_expired")
        assert.ok(!("trial" in invalid.json()))
    }
    assert.equal((await trial({ scope: "value", target: "status" })).statusCode, 409)
    assert.deepEqual((await trial({ scope: "value" })).json().fields, ["name"])
    const failed = await access("run", { ...key, read: partial, confirmed: true })
    assert.equal(failed.statusCode, 409)
    assert.equal(failed.json().code, "workspace_transform_expired")
    assert.doesNotMatch(failed.body, /private|lease/)
    const fresh = { ...key, read: await read(2) }
    assert.equal((await access("run", fresh)).statusCode, 403)
    assert.deepEqual((await access("run", { ...fresh, confirmed: true })).json().fields, ["name", "id", "status"])
})

test("trials reject swapped sessions, components, forged grants, stale revisions and unexpected values", async (t) => {
    const { post, read, access, login, store, id, document, cookie } = await fixture(t)
    const input = { ...candidate, read: await read() }
    const other = await login()
    for (const payload of [{ ...input, confirmed: false }, { ...input, passed: true }, { ...input, rows: [] }]) {
        const invalid = await access("trial", payload)
        assert.equal(invalid.statusCode, 400)
        assert.doesNotMatch(invalid.body, /private/)
    }
    assert.equal((await access("trial", input, other)).statusCode, 409)
    assert.equal((await access("trial", { ...input, componentId: "other" })).statusCode, 409)
    assert.equal((await access("trial", { ...input, read: "a".repeat(43) })).statusCode, 409)
    assert.equal((await post(root + "/transforms/trial", input, {})).statusCode, 409)
    assert.equal((await access("trial", input)).statusCode, 200)
    store.update(id, 1, { ...document, title: "new revision" })
    assert.equal((await access("trial", input)).statusCode, 409)
    await post("/api/auth/logout", {}, {}, cookie)
    assert.equal((await access("trial", input)).statusCode, 401)
})

test("activation belongs to the session, component, digest, source generation and current epoch", async (t) => {
    const { login, read, access, activate, scripts, id, store, cookie, app, sourceId } = await fixture(t)
    const { binding, key } = await activate()
    const input = { ...key, read: await read(2) }
    const denied = await access("run", input)
    assert.equal(denied.json().code, "workspace_transform_confirmation")
    assert.doesNotMatch(denied.body, /private/)
    for (const patch of [{ digest: "x".repeat(43) }, { componentId: "other" }, { target: "status" }]) {
        assert.equal((await access("run", { ...input, ...patch, confirmed: true })).statusCode, 409)
    }
    assert.equal((await access("run", { ...input, confirmed: true, fields: ["name", "status"] })).statusCode, 400)
    const started = await access("run", { ...input, confirmed: true })
    assert.equal(started.statusCode, 200, started.body)
    assert.equal(started.headers["cache-control"], "no-store")
    const { lease, ttlMs, instanceId, source: text, fields } = transformRunResponseSchema.parse(started.json())
    assert.deepEqual(fields, ["name", "id", "status"])
    assert.equal(text, source)
    assert.equal(ttlMs, TRANSFORM_TTL_MS)
    assert.equal((await access("run", { ...key, read: await read(2) })).statusCode, 200)
    const other = await login()
    assert.equal((await access("run", { ...key, read: await read(2, other) }, other)).statusCode, 403)
    assert.equal((await access("renew", { leases: [lease] }, other)).statusCode, 409)
    assert.equal((await access("renew", { leases: [lease] })).json().instanceId, instanceId)
    const changed = await app.inject({ method: "PUT", url: "/api/datasources/" + sourceId + "/metadata",
        headers: { ...WRITE_HEADERS, cookie }, payload: { revision: 1, tables: [], relations: [], access: { version: 3, tables: [{ name: "records", columns: ["id","name","status"].map(readableField) }] } } })
    assert.equal(changed.statusCode, 200, changed.body)
    assert.equal((await access("renew", { leases: [lease] })).statusCode, 409)
    assert.equal((await access("run", { ...input, confirmed: true })).statusCode, 409)
    const fresh = { ...key, read: await read(2) }
    assert.equal((await access("run", fresh)).statusCode, 403)
    const confirmed = await access("run", { ...fresh, confirmed: true })
    assert.equal(confirmed.statusCode, 200)
    store.write(() => scripts.rotate(id, binding, false))
    assert.equal((await access("renew", { leases: [confirmed.json().lease] })).statusCode, 409)
    assert.equal((await access("run", { ...key, read: await read(2) })).statusCode, 403)
})

test("pause does not contact a source, closes previous grants and cannot be bypassed by confirmation", async (t) => {
    const { read, access, activate, id, store } = await fixture(t)
    const { key } = await activate()
    const input = { ...key, read: await read(2), confirmed: true }
    const { lease } = transformRunResponseSchema.parse((await access("run", input)).json())
    const metadata = t.mock.method(DatasourceService.prototype, "describe", async () => { throw Error("offline") })
    const pause = { ...key, workspaceId: id, revision: 2 }
    assert.equal((await access("pause", { ...pause, revision: 1 })).statusCode, 409)
    delete process.env.SHURIVA_BROWSER_TRANSFORMS
    assert.deepEqual((await access("pause", pause)).json(), { paused: true })
    assert.equal(metadata.mock.callCount(), 0)
    assert.equal(store.revision(id), 2)
    metadata.mock.restore()
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    assert.equal((await access("renew", { leases: [lease] })).statusCode, 409)
    assert.equal((await access("run", input)).statusCode, 409)
    assert.equal((await access("run", { ...input, read: await read(2) })).json().code, "workspace_transform_paused")
})

test("one paused column cannot invalidate a different script in the same batch", async (t) => {
    const { read, access, activate, id, store, scripts } = await fixture(t)
    const { key, binding, bound } = await activate()
    const next: TransformSpec = { ...spec, target: "id" }
    const response = await access("trial", { ...candidate, spec: next, read: await read(2) })
    assert.deepEqual(response.json().fields, ["id", "status"])
    const { digest, bindingFingerprint } = transformTrialResponseSchema.parse(response.json())
    const other = { ...next, id: randomUUID(), digest, bindingFingerprint }
    const document = workspaceDocumentSchema.parse({ ...bound, components: [{ ...bound.components[0], transforms: [binding, other] }] })
    store.write(() => {
        store.update(id, 2, document)
        scripts.put(id, other, source)
        scripts.rotate(id, other, false)
    })
    const batch = await read(3)
    const run = { ...key, target: next.target, digest, read: batch }
    const sibling = await access("run", { ...key, read: batch, confirmed: true })
    assert.deepEqual(sibling.json().fields, ["name", "status"])
    const { lease, fields } = transformRunResponseSchema.parse((await access("run", { ...run, confirmed: true })).json())
    assert.deepEqual(fields, ["id", "status"])
    assert.equal((await access("pause", { ...key, workspaceId: id, revision: 3 })).statusCode, 200)
    assert.equal((await access("run", { ...key, read: batch })).statusCode, 409)
    assert.deepEqual((await access("run", run)).json().fields, ["id", "status"])
    assert.equal((await access("renew", { leases: [lease] })).statusCode, 200)
})

test("historical access requires explicit consent and cannot grant current execution or create a trial", async (t) => {
    const { id, post, url, access, activate, store, read } = await fixture(t)
    const { key, bound } = await activate()
    store.update(id, 2, { ...bound, title: "New title" })
    const input = { componentId: "table", revision: 3, targetRevision: 2 }
    const readId = randomUUID()
    const response = await post(url + "/versions/query", input, { ...ask, [VERSION_READ_HEADER]: readId })
    assert.equal(response.statusCode, 200, response.body)
    const prior = versionQueryResultSchema.parse(response.json())
    assert.equal(prior.versionDisplay.readId, readId)
    assert.ok(prior.transformRead && prior.transformRead !== readId)
    assert.equal((await access("trial", { ...candidate, read: prior.transformRead })).statusCode, 409)
    const run = { ...key, read: prior.transformRead }
    assert.equal((await access("run", run)).statusCode, 403)
    const granted = await access("run", { ...run, confirmed: true })
    assert.equal(granted.statusCode, 200)
    assert.deepEqual(granted.json().fields, ["name", "id", "status"])
    assert.equal((await access("run", run)).statusCode, 403)
    assert.equal((await access("run", { ...key, read: await read(3) })).statusCode, 403)
})

test("expired capabilities and tampered ciphertext never yield source or extend a lease", async (t) => {
    const { activate, storage, read, access } = await fixture(t)
    const { key } = await activate()
    const input = { ...key, confirmed: true, read: await read(2) }
    const { lease } = transformRunResponseSchema.parse((await access("run", input)).json())
    const shifted = performance.now() + TRANSFORM_TTL_MS + 1
    const time = t.mock.method(performance, "now", () => shifted)
    assert.equal((await access("renew", { leases: [lease] })).json().code, "workspace_transform_expired")
    assert.equal((await access("run", input)).json().code, "workspace_transform_expired")
    time.mock.restore()
    const stored = storage.db.prepare("SELECT document FROM workspaces").get()
    assert.doesNotMatch(JSON.stringify(stored), /private opaque/)
    storage.db.exec("UPDATE workspace_transform_sources SET payload = 'damaged'")
    const failed = await access("run", { ...input, read: await read(2) })
    assert.equal(failed.json().code, "workspace_transform_unavailable")
    assert.doesNotMatch(failed.body, /private|damaged/)
})
