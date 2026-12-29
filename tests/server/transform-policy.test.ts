import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { DatasourceService } from "../../server/datasources/service.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import {
    automaticTransformInputs, browserTransformsEnabled, transformFingerprint, transformProjection, validateTransformBindings,
} from "../../server/workspaces/transform-policy.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const records = { name: "records", columns: [
    { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" },
] }
const spec: TransformSpec = {
    version: 1, kind: "browser-js", target: "name", scope: "row", output: "text",
}
const root = "/api/workspaces"

function documents(sourceId: string) {
    const base = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 2 })
    const table = base.components[0]!
    assert.ok(table.type === "table")
    const query = base.queries[0]!
    const projection = resolveQueryTable(query, [records], "sqlite")
    const binding = { ...spec, id: randomUUID(), digest: "d".repeat(43),
        bindingFingerprint: transformFingerprint(table, query, spec, "sqlite", projection) }
    const component = { ...table, transforms: [binding] }
    const bound = workspaceDocumentSchema.parse({ ...base, components: [component] })
    return { base, table, query, binding, bound, component, projection }
}

test("a new target can be bound independently without reading a sibling script's target", () => {
    const { component, query, projection } = documents(randomUUID())
    const fingerprint = (value: TransformSpec) => transformFingerprint(component, query, value, "sqlite", projection)
    assert.notEqual(fingerprint(spec), fingerprint({ ...spec, target: "id" }))
    assert.notEqual(fingerprint(spec), fingerprint({ ...spec, scope: "value", target: "status" }))
    const current = transformProjection(component, query, "sqlite", projection)
    assert.deepEqual(automaticTransformInputs(current, "status", "row"), ["status", "id"])
    assert.deepEqual(automaticTransformInputs(current, "id", "page"), ["id", "status"])
    assert.deepEqual(automaticTransformInputs(current, "name", "row"), ["name", "id", "status"])
})

test("declared raw inputs are exact, separately authorized and bound to the approval", () => {
    const { component, query, projection } = documents(randomUUID())
    const fields = ["status", "name"]
    const scoped = { ...spec, target: "status", fields }
    const fingerprint = transformFingerprint(component, query, scoped, "sqlite", projection)
    const current = transformProjection(component, query, "sqlite", projection)
    assert.deepEqual(automaticTransformInputs(current, scoped.target, scoped.scope, fields), fields)
    assert.notEqual(fingerprint, transformFingerprint(component, query, { ...scoped, fields: ["status", "id"] }, "sqlite", projection))
    const altered = { ...records, columns: records.columns.map(c => c.name === "name" ? { ...c, type: "INTEGER" } : c) }
    assert.notEqual(fingerprint, transformFingerprint(component, query, scoped, "sqlite", resolveQueryTable(query, [altered], "sqlite")))
    const hidden = { ...component, columns: [{ field: "name", hidden: true }] }
    assert.throws(() => transformFingerprint(hidden, query, scoped, "sqlite", projection), { reason: "workspace_transform_binding" })
    const denied = transformProjection(component, query, "sqlite", projection, name => name !== "name")
    for (const requested of [fields, ["status", "absent"], ["name", "status"], ["status", "status"]]) {
        assert.throws(() => automaticTransformInputs(denied, scoped.target, scoped.scope, requested), { reason: "workspace_transform_binding" })
    }
})

async function fixture(t: TestContext) {
    const { app, login, storage, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const sourceId = await createSource(cookie, "Transforms", createSqliteFile("test", ["First"]))
    const store = new WorkspaceStore(storage)
    const headers = { ...WRITE_HEADERS, cookie }
    const current = { ...headers, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    function send(method: "GET" | "POST" | "PUT", url: string, payload?: object, negotiated = true) {
        const selected = negotiated ? current : headers
        return app.inject({
            method, url, payload,
            headers: url.endsWith("/versions/query") ? { ...selected, [VERSION_READ_HEADER]: randomUUID() } : selected,
        })
    }
    return { ...documents(sourceId), app, headers: current, store, send,
        anotherSource: () => createSource(cookie, "Another", createSqliteFile("other", [])) }
}

test("browser transforms require exact instance opt-in and cannot be supplied to ordinary creation or preview", async (t) => {
    const prior = process.env.SHURIVA_BROWSER_TRANSFORMS
    t.after(() => {
        if (prior === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = prior
    })
    delete process.env.SHURIVA_BROWSER_TRANSFORMS
    assert.equal(browserTransformsEnabled(), false)
    process.env.SHURIVA_BROWSER_TRANSFORMS = "true"
    assert.equal(browserTransformsEnabled(), false)
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    assert.equal(browserTransformsEnabled(), true)
    const { app, headers, send, base, bound, store } = await fixture(t)
    for (const payload of [bound, { document: base, initialDocument: bound }, { document: bound, initialDocument: base }]) {
        const response = await app.inject({ method: "POST", url: root, payload, headers: { ...headers, "idempotency-key": randomUUID() } })
        assert.equal(response.statusCode, 400, response.body)
        assert.equal(response.json().code, "workspace_transform_change")
    }
    assert.equal((await send("POST", root + "/preview", { document: bound, componentId: "table" })).statusCode, 400)
    assert.deepEqual(store.summaries(), [])
    const ordinary = await send("POST", root, base, false)
    assert.equal(ordinary.statusCode, 201)
    assert.deepEqual(ordinary.json().document, base)
    const injected = await send("PUT", root + "/" + ordinary.json().id, { revision: 1, document: bound })
    assert.equal(injected.json().code, "workspace_transform_change")
})

test("descriptor negotiation protects full reads, saved and draft queries, version reads and ordinary writes", async (t) => {
    const { store, send, bound, base, component, binding } = await fixture(t)
    // Only a trusted storage fixture supplies a descriptor. No source or runtime exists in this phase.
    const { id, revision } = store.create(bound, base)
    const url = root + "/" + id
    const params = { revision, componentId: "table" }
    const preview = { document: bound, baseline: { id, revision }, componentId: "table" }
    const version = { revision, targetRevision: revision }
    const requests = [
        ["GET", url], ["POST", url + "/query", params], ["POST", root + "/preview", preview],
        ["POST", url + "/versions/preview", version], ["POST", url + "/versions/query", { ...version, ...params }],
    ] as const
    for (const [method, path, body] of requests) {
        const old = await send(method, path, body, false)
        assert.equal(old.json().code, "workspace_transform_protocol", path + old.body)
        const accepted = await send(method, path, body)
        assert.equal(accepted.statusCode, 200, path + accepted.body)
    }
    for (const negotiated of [false, true]) {
        const list = await send("GET", root, undefined, negotiated)
        assert.equal(list.statusCode, 200, list.body)
        assert.deepEqual(list.json(), store.summaries())
        assert.doesNotMatch(list.body, /"document"|"transforms"|"bindingFingerprint"/)
    }
    const renamed = { ...bound, title: "改标题" }
    assert.equal((await send("PUT", url, { revision, document: renamed }, false)).statusCode, 409)
    for (const document of [base, { ...bound, components: [{ ...component, id: "sibling" }] },
        { ...bound, components: [{ ...component, transforms: [{ ...binding, digest: "x".repeat(43) }] }] },
        { ...bound, components: [{ ...component, transforms: [{ ...binding, id: randomUUID() }] }] }]) {
        assert.equal((await send("PUT", url, { revision, document })).json().code, "workspace_transform_change")
        assert.equal((await send("POST", root + "/preview", { ...preview, document })).json().code, "workspace_transform_change")
    }
    assert.equal((await send("PUT", url, { revision, history: "undo" })).json().code, "workspace_transform_review")
    assert.equal(store.revision(id), revision)
    const saved = await send("PUT", url, { revision, document: renamed })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.deepEqual(saved.json().document, renamed)
    assert.equal(saved.json().revision, revision + 1)
})

test("only the target's type and lineage bind a script within the same component, scope, query and grouping", () => {
    const { table, query, projection, component } = documents(randomUUID())
    const fingerprint = (input = query, output = projection, proposed = spec) =>
        transformFingerprint(table, input, proposed, "sqlite", output)
    const original = fingerprint()
    assert.notEqual(original, fingerprint({ ...query, datasourceId: randomUUID() }))
    assert.notEqual(original, transformFingerprint({ ...table, id: "other" }, query, spec, "sqlite", projection))
    assert.notEqual(original, transformFingerprint({ ...table, queryId: "other" }, { ...query, id: "other" }, spec, "sqlite", projection))
    assert.notEqual(original, fingerprint(query, projection, { ...spec, scope: "page" }))
    assert.notEqual(original, fingerprint({ ...query, sql: query.sql!.replace("SELECT", "SELECT DISTINCT") }))
    for (const fields of [["name"], ["status", "name", "id"]]) {
        const edited = { ...query, fields, sql: "SELECT " + fields.join(", ") + " FROM records", identity: fields.includes("id") ? query.identity : undefined }
        assert.equal(original, fingerprint(edited, resolveQueryTable(edited, [records], "sqlite")))
    }
    const blob = { ...records, columns: records.columns.map((c) => c.name === "status" ? { ...c, type: "BLOB" } : c) }
    const binary = resolveQueryTable(query, [blob], "sqlite")
    assert.equal(original, fingerprint(query, binary))
    assert.deepEqual(automaticTransformInputs(transformProjection(component, query, "sqlite", binary), "name", "row"), ["name", "id"])
    assert.throws(() => fingerprint(query, binary, { ...spec, target: "status" }), { reason: "workspace_transform_binding" })
    const changed = { ...records, columns: records.columns.map((c) => c.name === "name" ? { ...c, type: "INTEGER" } : c) }
    assert.notEqual(original, fingerprint(query, resolveQueryTable(query, [changed], "sqlite")))
    assert.throws(() => validateTransformBindings(component, query, "sqlite", {
        ...projection, outputTable: { ...projection.outputTable, columns: records.columns.filter((c) => c.name !== "name") },
    }), { reason: "workspace_transform_binding" })
    const grouped = (field: string, fn: "count" | "countDistinct") => {
        const input = { ...query, fields: ["name", "total"], sql: "SELECT name, COUNT(" + (fn === "countDistinct" ? "DISTINCT " : "") + field + " ) AS total FROM records GROUP BY name", identity: undefined, annotations: { dimensions: ["name"], measures: [{ fn, field, as: "total" }] } }
        return fingerprint(input, resolveQueryTable(input, [records], "sqlite"), {
            ...spec, target: "total",
        })
    }
    assert.notEqual(grouped("id", "count"), grouped("id", "countDistinct"))
    assert.notEqual(grouped("id", "count"), grouped("status", "count"))
    const relationId = randomUUID()
    const related = (toTable: string) => {
        const input = { ...query, fields: ["name", "linked"], identity: undefined, sql: "SELECT r.name, c.status AS linked FROM records r JOIN " + toTable + " c ON r.id = c.id" }
        const relation = { id: relationId, fromTable: records.name, toTable, mappings: [{ from: "id", to: "id" }] }
        return fingerprint(input, resolveQueryTable(input, [records, { ...records, name: toTable }], "sqlite", [relation]), {
            ...spec, target: "linked",
        })
    }
    assert.notEqual(related("first"), related("second"))
})

test("mismatched stored fingerprints fail before row delivery for current, preview and historical reads", async (t) => {
    const { store, send, bound, component, binding } = await fixture(t)
    const reads = t.mock.method(DatasourceService.prototype, "execute")
    const document = { ...bound, components: [{ ...component, transforms: [{ ...binding, bindingFingerprint: "z".repeat(43) }] }] }
    const { id, revision } = store.create(document)
    const url = root + "/" + id
    const request = { revision, componentId: component.id }
    for (const [path, payload] of [
        [url + "/query", request],
        [url + "/versions/query", { ...request, targetRevision: revision }],
        [root + "/preview", { document, baseline: { id, revision }, componentId: component.id }],
    ] as const) {
        const reply = await send("POST", path, payload)
        assert.equal(reply.json().code, "workspace_transform_binding", reply.body)
        assert.doesNotMatch(reply.body, /First/)
    }
    assert.equal(reads.mock.callCount(), 0)
})

test("unchanged descriptors cannot silently follow an identically shaped query on another source", async (t) => {
    const { store, send, bound, anotherSource } = await fixture(t)
    const { id, revision } = store.create(bound)
    const moved = structuredClone(bound)
    moved.queries[0]!.datasourceId = await anotherSource()
    const reads = t.mock.method(DatasourceService.prototype, "execute")
    const preview = await send("POST", root + "/preview", { document: moved, baseline: { id, revision }, componentId: "table" })
    assert.equal(preview.json().code, "workspace_transform_binding")
    const result = await send("PUT", root + "/" + id, { revision, document: moved })
    assert.equal(result.json().code, "workspace_transform_binding")
    assert.equal(store.revision(id), revision)
    assert.deepEqual(store.requireWorkspace(id).document, bound)
    assert.equal(reads.mock.callCount(), 0)
})
