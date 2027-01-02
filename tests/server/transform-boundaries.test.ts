import { fixturePrepareRead, proposalDocument } from "../fixtures/assistant-input.js"
import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test from "node:test"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { sqlReadInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { transformFingerprint } from "../../server/workspaces/transform-policy.js"
import { transformDigest } from "../../server/workspaces/transform-store.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import {
    TRANSFORM_HEADER, TRANSFORM_PROTOCOL, transformBindingSchema, transformSourceSchema, transformSpecSchema,
} from "../../shared/schemas/browser-transform.js"
import { workspaceDocumentSchema, workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { assertClarification, assertDraft, scriptedTurn, assistantInput, finishDraft, type MockContext, toolCall, turnOptions, unavailableExplanation } from "../fixtures/assistant-input.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const datasourceId = randomUUID()
const query = {
    id: "records",
    datasourceId,
    table: "records",
    fields: ["id", "name", "status"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id, name, status FROM records",
    identity: "id",
}
const base = { id: "table", title: "记录", queryId: query.id }
const table = { ...base, type: "table" }
const detail = { ...base, id: "detail", type: "detail" }
const chart = { ...base, id: "chart", type: "chart", chartType: "line", xField: "name", yField: "id" }
const metric = { ...base, id: "metric", type: "metric", field: "id" }
const doc = (...components: object[]) => ({ version: 3, title: "记录", queries: [query], components })
const inputs = (...fields: string[]) => fields.map((field, index) => ({ slot: "v" + (index + 1), field }))
const spec = { version: 1, kind: "browser-js", target: "name", scope: "value", output: "text" }
const digest = createHash("sha256").update("opaque-content").digest("base64url")
const bindingFingerprint = createHash("sha256").update("opaque-origin").digest("base64url")
const binding = (patch: object = {}) => ({ ...spec, id: randomUUID(), digest, bindingFingerprint, ...patch })
const numeric = { target: "id", output: "number" }
const row = { scope: "row" }

test("source is opaque text bounded in UTF-8 and rejects lossy Unicode input", () => {
    const exact = "🍎".repeat(262144)
    assert.equal(transformSourceSchema.parse(exact), exact)
    assert.ok(transformSourceSchema.safeParse("x".repeat(16_385)).success)
    for (const text of ["", "  ", "a\0b", "\ud800", "\udfff", exact + "a", { value: "x" }]) {
        assert.equal(transformSourceSchema.safeParse(text).success, false)
    }
})

test("transform specifications and server-bound descriptors have separate strict, bounded shapes", () => {
    const bound = binding()
    const all = inputs("name", ...Array.from({ length: 99 }, (_, i) => `字段 ${i}`))
    for (const item of [spec, { ...spec, ...row }, { ...spec, ...numeric, scope: "page" }]) {
        assert.deepEqual(transformSpecSchema.parse(item), item)
    }
    assert.deepEqual(transformBindingSchema.parse(bound), bound)
    assert.equal(transformBindingSchema.safeParse(spec).success, false)
    assert.equal(transformSpecSchema.safeParse(bound).success, false)
    for (const patch of [
        { id: "local" }, { digest: digest.slice(1) }, { bindingFingerprint: bindingFingerprint + "=" },
        { digest: "+" + digest.slice(1) }, { bindingFingerprint: "/" + bindingFingerprint.slice(1) },
    ]) assert.equal(transformBindingSchema.safeParse({ ...bound, ...patch }).success, false)

    let nested: unknown = "name"
    for (let i = 0; i < 512; i++) nested = { field: nested }
    for (const patch of [
        { version: 2 }, { kind: "native" }, { scope: "workspace" }, { output: "html" },
        { target: "" }, { target: "t".repeat(256) }, { inputs: [] }, { inputs: inputs("status") },
        { fields: ["status"] }, { fields: ["name", "status"] }, { inputs: inputs("name") }, { ...row, inputs: inputs("name", "status") },
        { ...row, inputs: [...all, { slot: "v101", field: "g" }] },
        { ...row, inputs: inputs("name", "name") }, { ...row, inputs: inputs("status", "name") },
        { ...row, inputs: [{ slot: "v1", field: "name" }, { slot: "v1", field: "status" }] },
        { inputs: [{ slot: "v1", field: "name", sourceId: datasourceId }] },
        { inputs: [{ slot: "v1", field: nested }] }, { source: "opaque-content" }, { ciphertext: "private" },
        { enabled: true }, { activation: randomUUID() }, { passed: true }, { data: [{}] },
    ]) {
        assert.equal(transformSpecSchema.safeParse({ ...spec, ...patch }).success, false)
        assert.equal(transformBindingSchema.safeParse({ ...bound, ...patch }).success, false)
    }
})

test("stored scripts use the current descriptor and never accept or hash positional input slots", () => {
    const current = binding()
    const legacy = { ...current, inputs: inputs("name") }
    const snapshot = (item: object) => doc({ ...table, transforms: [item] })
    assert.deepEqual(storedWorkspaceDocumentSchema.parse(snapshot(current)), workspaceDocumentSchema.parse(snapshot(current)))
    assert.equal(storedWorkspaceDocumentSchema.safeParse(snapshot(legacy)).success, false)
    assert.equal(workspaceDocumentSchema.safeParse(snapshot(legacy)).success, false)
    for (const scope of ["value", "row", "page"]) {
        const parsed = transformSpecSchema.parse({ ...spec, scope })
        const bytes = JSON.stringify(["quickjs-sync", TRANSFORM_PROTOCOL, parsed, "opaque-content"])
        assert.equal(transformDigest(parsed, "opaque-content"), createHash("sha256").update(bytes).digest("base64url"))
    }
    for (const patch of [
        { scope: "row" }, { scope: "page" }, { inputs: [] }, { inputs: inputs("status") }, { inputs: inputs("name", "status") },
        { inputs: [{ slot: "v2", field: "name" }] }, { inputs: [{ slot: "v1", field: "name", sourceId: datasourceId }] },
        { source: "opaque-content" }, { enabled: true },
    ]) assert.equal(storedWorkspaceDocumentSchema.safeParse(snapshot({ ...legacy, ...patch })).success, false, JSON.stringify(patch))
})

test("only supported component targets can own bindings and model descriptions omit them", () => {
    const permitted = [
        { ...table, transforms: [binding()] },
        { ...detail, transforms: [binding(row)] },
        { ...chart, transforms: [binding(), binding({ ...numeric, scope: "page" })] },
        { ...chart, id: "extra-input", transforms: [binding(row)] },
        { ...metric, transforms: [binding(numeric)] },
    ]
    const parsed = workspaceDocumentSchema.parse(doc(...permitted))
    assert.deepEqual(parsed.components, permitted)
    const description = JSON.stringify(describeForModel(parsed))
    assert.doesNotMatch(description, /transforms|bindingFingerprint|browser-js/)
    assert.ok(!description.includes(digest))
    for (const item of permitted) {
        const { transforms: _, ...plain } = item
        assert.ok(workspaceProposalSchema.safeParse(doc(plain)).success)
        assert.equal(workspaceProposalSchema.safeParse(doc(item)).success, false)
        const add = (component: object) => ({ operations: [{ type: "component.add", component }] })
        assert.ok(workspaceOperationsSchema.safeParse(add(plain)).success)
        assert.equal(workspaceOperationsSchema.safeParse(add(item)).success, false)
        assert.equal(workspaceDocumentSchema.safeParse({ ...doc(plain), version: 1 }).success, false)
        assert.equal(workspaceDocumentSchema.safeParse({ ...doc(item), version: 1 }).success, false)
    }
    for (const item of [
        { ...base, id: "count", type: "count" },
        { id: "hint", type: "placeholder", title: "说明", description: "待接入" },
    ]) {
        assert.ok(workspaceDocumentSchema.safeParse(doc(table, item)).success)
        assert.equal(workspaceDocumentSchema.safeParse(doc(table, { ...item, transforms: [binding()] })).success, false)
    }
})

test("bindings support independent siblings but reject hidden targets, conflicting display rules and target drift", () => {
    const name = binding()
    const status = binding({ target: "status" })
    const displayPlan = { version: 1, rules: [{
        id: "empty", when: { op: "isEmpty", input: { op: "cell" } }, then: { op: "literal", value: "-" },
    }] }
    const withPlan = (field: string) => ({ ...table, columns: [{ field, displayPlan }] })
    for (const item of [
        { ...detail, transforms: [binding({ scope: "page" })] },
        { ...metric, transforms: [binding({ ...numeric, scope: "page" })] },
        { ...chart, transforms: [binding({ output: "number" })] },
        { ...chart, transforms: [binding({ ...numeric, output: "text" })] },
        { ...table, transforms: [binding(row), status] },
        { ...table, transforms: [binding(row)], columns: [{ field: "status", hidden: true }] },
    ]) assert.ok(workspaceDocumentSchema.safeParse(doc(item)).success)
    for (const item of [
        { ...withPlan("status"), transforms: [name] },
        { ...withPlan("status"), transforms: [binding(row)] },
        { ...table, transforms: [name, binding()] },
        { ...table, transforms: [binding({ target: "other" })] },
        { ...table, transforms: [binding({ ...row, inputs: inputs("name", "other") })] },
        { ...table, transforms: [binding(row)], columns: [{ field: "name", hidden: true }] },
        { ...withPlan("name"), transforms: [name] },
        { ...table, transforms: [binding(numeric)] },
        { ...detail, transforms: [binding(numeric)] },
        { ...metric, transforms: [name] },
        { ...chart, transforms: [status] },
    ]) assert.equal(workspaceDocumentSchema.safeParse(doc(item)).success, false, JSON.stringify(item))
    const configured = { ...table, transforms: [name] }
    assert.equal(workspaceDocumentSchema.safeParse(doc(configured, { ...detail, transforms: [name] })).success, false)
    const many = Array.from({ length: 17 }, (_, i) => ({ ...table, id: "t" + i, transforms: [binding()] }))
    assert.ok(workspaceDocumentSchema.safeParse(doc(...many.slice(0, 16))).success)
    assert.ok(workspaceDocumentSchema.safeParse(doc(...many)).success)
    assert.ok(workspaceDocumentSchema.safeParse(doc({ ...table, transforms: [binding({ ...row, fields: ["name", "status"] })] })).success)
    for (const fields of [["name", "name"], ["name", "other"], ["status", "name"]])
        assert.equal(workspaceDocumentSchema.safeParse(doc({ ...table, transforms: [binding({ ...row, fields })] })).success, false)
})

const catalog = [{ name: query.table, columns: query.fields.map((name) => ({ name, type: name === "id" ? "INTEGER" : "TEXT", primaryKeyPosition: name === "id" ? 1 : undefined })) }]
const sources = {
    getPublic: (id: string) => ({ id, name: id, engine: "sqlite" as const }),
    describe: async () => ({ tables: catalog, warnings: [], preferences: { ...emptyDatasourcePreferences(), access: testAccess(catalog) } }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
}

test("query tools, mixed edit batches and full model drafts cannot inject private bindings", async () => {
    const transforms = [binding()]
    const column = { field: "name", width: 180 }
    const rows = { id: query.id, datasourceId, sql: query.sql }
    assert.ok(sqlReadInputSchema.safeParse(rows).success)
    assert.equal(sqlReadInputSchema.safeParse({ ...rows, transforms }).success, false)
    assert.equal(sqlReadInputSchema.safeParse({ ...rows, columns: [{ ...column, transforms }] }).success, false)
    const rename = { type: "component.update", componentId: table.id, changes: { title: "新记录" } }
    for (const invalid of [
        { type: "component.update", componentId: table.id, changes: { title: "新记录", transforms } },
        { type: "component.update", componentId: table.id, changes: { columns: [{ ...column, transforms }] } },
    ]) assert.equal(workspaceOperationsSchema.safeParse({ operations: [rename, invalid] }).success, false)

    const current = workspaceDocumentSchema.parse(doc(table))
    const proposed = { ...table, columns: [column] }
    for (const mode of ["create", "replace"] as const) {
        const task = { current: mode === "replace" ? current : undefined, instruction: "姓名列宽改为 180", datasourceIds: [datasourceId] }
        const propose = (item: object) => scriptedTurn(sources, task, mode, () => ({ ...doc(item), queries: task.current ? [{ id: query.id }] : [{ id: query.id, datasourceId, sql: query.sql }] }), query.table)
        assert.deepEqual(assertDraft(await propose(proposed)), workspaceDocumentSchema.parse(doc(proposed)))
        assertClarification(await propose({ ...proposed, transforms }))
    }
})

test("ordinary AI edits preserve the hidden binding and cannot transfer it to a replacement component", async () => {
    const current = workspaceDocumentSchema.parse(doc({ ...table, transforms: [binding(row)] }, detail))
    const component = current.components[0]
    const records = current.queries[0]!
    assert.ok(component?.type === "table" && component.transforms?.[0])
    const privateBinding = component.transforms[0]
    privateBinding.bindingFingerprint = transformFingerprint(component, records, privateBinding, "sqlite",
        resolveQueryTable(records, catalog, "sqlite"))
    const task = { current, instruction: "把记录表改名为清单", datasourceIds: [datasourceId] }
    const rename = { ...table, title: "清单" }
    const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 1, document: current, localRevision: 0 }
    async function propose(item: object, mode: "operations" | "replace" = "replace") {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                const data = JSON.stringify(context)
                assert.doesNotMatch(data, /transforms|bindingFingerprint|browser-js/)
                assert.ok(!data.includes(privateBinding.id) && !data.includes(privateBinding.digest))
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                const last = (context as MockContext).results.at(-1)
                if (!last) return toolCall("describe_workspace", {})
                if (last.tool === "propose_workspace") return finishDraft(last.ref)
                return toolCall("propose_workspace", mode === "replace" ? { replace:proposalDocument({ ...doc(item,detail),queries:[{id:query.id}] }) } : {operations:[item]})
            },
        }))
        const blocks = await assistant.turn({ ...assistantInput(task), editor }, { ...turnOptions, transformProtocol: true })
        return blocks
    }
    const expected = workspaceDocumentSchema.parse(doc({ ...rename, transforms: [privateBinding] }, detail))
    assert.deepEqual(assertDraft(await propose(rename)), expected)
    assertClarification(await propose({ ...rename, id: "another" }))
    assertClarification(await propose({ ...rename, transforms: [privateBinding] }))
    const hidden = { ...rename, columns: [{ field: "status", hidden: true }] }
    assert.deepEqual(assertDraft(await propose(hidden)), workspaceDocumentSchema.parse(doc({ ...hidden, transforms: [privateBinding] }, detail)))
    assertClarification(await propose({ ...rename, columns: [{ field: "name", hidden: true }] }))
    assertClarification(await propose({ type: "component.remove", componentId: component.id }, "operations"))
    assert.equal(component.title, table.title)
})

test("ordinary HTTP writes and previews cannot smuggle descriptors even with a negotiated client", async (t) => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "空表", createSqliteFile("empty", []))
    const headers = { ...WRITE_HEADERS, cookie }
    const path = "/api/workspaces"
    const document = workspaceDocumentSchema.parse({ ...documentFor(source), version: 3 })
    const injected = { ...document, components: [{ ...table, transforms: [binding()] }] }
    assert.ok(workspaceDocumentSchema.safeParse(injected).success)
    const created = await app.inject({ method: "POST", url: path, headers, payload: document })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const url = path + "/" + id
    const preview = { document, componentId: table.id, baseline: { id, revision } }
    assert.equal((await app.inject({ method: "POST", url: path + "/preview", headers, payload: preview })).statusCode, 200)
    for (const options of [headers, { ...headers, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }]) {
        for (const payload of [injected, { document, initialDocument: injected }, { document: injected, initialDocument: document }]) {
            const rejected = await app.inject({ method: "POST", url: path, headers: { ...options, "idempotency-key": randomUUID() }, payload })
            assert.equal(rejected.statusCode, 400, rejected.body)
            assert.ok(!rejected.body.includes(digest))
        }
        const change = { revision, document: injected }
        assert.equal((await app.inject({ method: "PUT", url, headers: options, payload: change })).statusCode, 409)
        const standalone = { ...preview, document: injected, baseline: undefined }
        const againstSaved = { ...preview, document: injected }
        for (const [payload, expected] of [[standalone, 400], [againstSaved, 409]] as const) {
            const response = await app.inject({ method: "POST", url: path + "/preview", headers: options, payload })
            assert.equal(response.statusCode, expected, response.body)
        }
    }
    const direct = { revision, document, transformChanges: [{ target: "name", passed: true, source: "private-marker" }] }
    const rejected = await app.inject({ method: "PUT", url, headers, payload: direct })
    assert.equal(rejected.statusCode, 400)
    assert.doesNotMatch(rejected.body, /private-marker/)
    const current = (await app.inject({ method: "GET", url, headers })).json()
    assert.equal(current.revision, revision)
    assert.deepEqual(current.document, document)
    const next = { ...document, title: "改名后" }
    const saved = await app.inject({ method: "PUT", url, headers, payload: { revision, document: next } })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.deepEqual(saved.json().document, next)
})

test("negotiation gates saved and historical reads without authorizing moves, removal or restore", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "空表", createSqliteFile("empty", []))
    const plain = workspaceDocumentSchema.parse({ ...documentFor(source), version: 3 })
    const document = workspaceDocumentSchema.parse({ ...plain, components: [{ ...table, transforms: [binding()] }] })
    const current = document.components[0]
    const records = document.queries[0]!
    assert.ok(current?.type === "table" && current.transforms?.[0])
    const columns = records.fields.map((name) => ({ name, type: name === "id" ? "INTEGER" : "TEXT", primaryKeyPosition: name === "id" ? 1 : undefined }))
    const projection = resolveQueryTable(records, [{ name: records.table, columns }], "sqlite")
    const descriptor = current.transforms[0]
    descriptor.bindingFingerprint = transformFingerprint(current, records, descriptor, "sqlite", projection)
    // Seed the read side directly. The ordinary create route must never mint a binding.
    const store = new WorkspaceStore(storage)
    const { id, revision } = store.create(document, plain)
    const url = "/api/workspaces/" + id
    const old = { ...WRITE_HEADERS, cookie }
    const headers = { ...old, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    const query = { revision, componentId: table.id }
    const rename = { revision, document: { ...document, title: "仅改标题" } }
    const draft = assistantInput({ current: document, instruction: "改标题", datasourceIds: [source] })
    const editor = { kind: "saved", workspaceId: id, revision, document, localRevision: 0 }
    for (const [requestHeaders, payload, reason] of [
        [headers, draft, "workspace_transform_change"],
        [old, { ...draft, editor }, "workspace_transform_protocol"],
        [headers, { ...draft, editor: { ...editor, document: plain } }, "workspace_transform_change"],
    ] as const) {
        const rejected = await app.inject({ method: "POST", url: "/api/assistant/turns", headers: requestHeaders, payload })
        assert.equal(rejected.json().code, reason, rejected.body)
        assert.ok(!rejected.body.includes(digest))
    }
    for (const requestHeaders of [old, ...["1", "2", "3", "4"].map((version) => ({ ...old, [TRANSFORM_HEADER]: version }))]) {
        const response = await app.inject({ method: "GET", url, headers: requestHeaders })
        assert.equal(response.statusCode, 409)
        assert.ok(!response.body.includes(digest))
        const list = await app.inject({ method: "GET", url: "/api/workspaces", headers: requestHeaders })
        assert.equal(list.statusCode, 200)
        assert.equal(list.json()[0].id, id)
        assert.doesNotMatch(list.body, /"document"|"transforms"/)
        assert.ok(!list.body.includes(digest))
        assert.equal((await app.inject({ method: "POST", url: url + "/query", headers: requestHeaders, payload: query })).statusCode, 409)
        assert.equal((await app.inject({ method: "PUT", url, headers: requestHeaders, payload: rename })).statusCode, 409)
    }
    const saved = await app.inject({ method: "GET", url, headers })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.deepEqual(saved.json().document, document)
    const result = await app.inject({ method: "POST", url: url + "/query", headers, payload: query })
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json().rows, [])
    const restored = { revision, history: "restore", targetRevision: 0, confirmBindings: true }
    for (const change of [
        restored, { revision, history: "undo", confirmBindings: true }, { revision, document: plain },
        { revision, document: { ...document, components: [{ ...current, id: "another" }] } },
        { revision, document: { ...document, components: [{ ...current, transforms: [{ ...descriptor, id: randomUUID() }] }] } },
    ]) {
        const rejected = await app.inject({ method: "PUT", url, headers, payload: change })
        assert.equal(rejected.statusCode, 409, rejected.body)
    }
    assert.equal(store.revision(id), revision)
    const success = await app.inject({ method: "PUT", url, headers, payload: rename })
    assert.equal(success.statusCode, 200, success.body)
    assert.deepEqual(success.json().document, rename.document)
    const target = { revision: revision + 1, targetRevision: revision }
    const historyHeaders = { ...old, [VERSION_READ_HEADER]: randomUUID() }
    for (const kind of ["preview", "query"]) {
        const path = url + "/versions/" + kind
        const payload = kind === "preview" ? target : { ...target, componentId: table.id }
        const request = { method: "POST" as const, url: path, payload }
        assert.equal((await app.inject({ ...request, headers: historyHeaders })).statusCode, 409)
        const response = await app.inject({ ...request, headers: { ...historyHeaders, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL } })
        assert.equal(response.statusCode, 200, response.body)
    }
})
