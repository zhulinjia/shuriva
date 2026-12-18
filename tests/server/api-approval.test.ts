import { strict as assert } from "node:assert"
import { test } from "node:test"
import { buildSchema, graphql } from "graphql"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { importGraphql } from "../../server/datasources/api/graphql.js"

for (const engine of ["rest", "graphql"] as const) test(engine + " requires a reviewed saved form and exactly one external submission", async t => {
    const sdl = "type Query { health: Boolean } type Mutation { submit(name: String!): Boolean! }"
    let invoked = 0
    function submit({ name }: { name: string }) {
        assert.equal(name, "local-only")
        invoked++
        return true
    }
    const { app, headers, source, save, calls } = await apiFixture(t, (_url, body) => {
        const input = JSON.parse(body)
        if (engine === "rest") return { ok: submit(input) }
        return graphql({ schema: buildSchema(sdl), source: input.query, variableValues: input.variables, rootValue: { submit } })
    })
    const write = engine === "graphql" ? importGraphql(sdl).operations.find(op => op.kind === "write")! :
        operation({ id: "submit", name: "申请", method: "POST", path: "/submit", kind: "write", fields: [], result: [],
            inputs: [{ key: "name", type: "string", required: true }], success: { path: ["ok"], equals: true } })
    write.enabled = true
    const { id, revisions } = await save({ ...source, engine, operations: [write], schema: engine === "graphql" ? sdl : undefined })
    const bind = { id: "send", operationId: write.id, datasourceId: id, revision: revisions[write.id] }
    const doc = { version: 2, title: "提交申请", queries: [], components: [], apiActions: [bind] }
    const request = (method: "POST" | "PUT" | "GET" | "DELETE", url: string, payload?: object) =>
        app.inject({ method, url: "/api/" + url, headers, payload })
    const send = (path: string, payload: object) => request("POST", "workspaces/api/actions/" + path, payload)
    assert.ok((await request("POST", "workspaces", { ...doc, apiActions: [] })).statusCode >= 400)
    assert.ok((await request("POST", "workspaces", { ...doc, apiActions: [{ ...bind, revision: "b".repeat(64) }] })).statusCode >= 400)
    const saved = await request("POST", "workspaces", doc)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id: workspaceId, revision } = saved.json()
    const input = { workspaceId, revision, actionId: bind.id, inputs: { name: "local-only" } }
    const prepare = async () => {
        const result = await send("prepare", input)
        assert.equal(result.statusCode, 200, result.body)
        const { target, values, ticket } = result.json()
        assert.ok(target.includes(source.endpoint))
        assert.deepEqual(values, input.inputs)
        return { ...input, ticket, confirmed: true }
    }
    const cancelled = await prepare()
    assert.equal((await send("cancel", { ticket: cancelled.ticket })).statusCode, 200)
    assert.ok((await send("confirm", cancelled)).statusCode >= 400)
    assert.ok((await request("DELETE", "datasources/" + id)).statusCode >= 400)
    const a = await prepare()
    const b = await prepare()
    assert.ok((await send("confirm", { ...a, confirmed: false })).statusCode >= 400)
    assert.ok((await send("confirm", { ...a, inputs: { name: "changed" } })).statusCode >= 400)
    assert.equal(calls.length, 0)
    const results = await Promise.all([a, a, b].map(item => send("confirm", item)))
    assert.ok(results.some(res => res.statusCode === 200 && res.json().state === "succeeded"), results.map(r => r.body).join())
    assert.equal(calls.length, 1)
    assert.equal(invoked, 1)
    const list = await request("GET", "workspaces/" + workspaceId + "/api-actions")
    assert.equal(list.statusCode, 200)
    assert.equal(list.json().length, 1)
    assert.doesNotMatch(list.body, /local-only|ticket|127\.0\.0\.1/)
    const pending = await prepare()
    const updated = await request("PUT", "workspaces/" + workspaceId, { revision, document: { ...doc, title: "另一个版本" } })
    assert.equal(updated.statusCode, 200, updated.body)
    assert.ok((await send("confirm", pending)).statusCode >= 400)
    assert.equal(calls.length, 1)
})

test("signing out while a confirmed operation settles withholds its receipt without a second dispatch", async t => {
    let start!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const { app, headers, source, save, calls, storage } = await apiFixture(t, async () => {
        start()
        await held
        return { ok: true }
    })
    const write = operation({ id: "submit", name: "申请", method: "POST", path: "/submit", kind: "write", enabled: true,
        inputs: [], fields: [], result: [], success: { path: ["ok"], equals: true } })
    const { id, revisions } = await save({ ...source, operations: [write] })
    const post = (path: string, payload: object) => app.inject({ method: "POST", headers, url: "/api/" + path, payload })
    const saved = await post("workspaces", { version: 2, title: "申请", queries: [], components: [], apiActions: [
        { id: "send", operationId: write.id, datasourceId: id, revision: revisions[write.id] },
    ] })
    assert.equal(saved.statusCode, 201, saved.body)
    const input = { workspaceId: saved.json().id, revision: saved.json().revision, actionId: "send", inputs: {} }
    const review = await post("workspaces/api/actions/prepare", input)
    assert.equal(review.statusCode, 200, review.body)
    const confirmed = { ...input, ticket: review.json().ticket, confirmed: true }
    const pending = post("workspaces/api/actions/confirm", confirmed)
    try {
        await Promise.race([started, pending.then(response => assert.fail(response.body))])
        assert.equal((await post("auth/logout", {})).statusCode, 200)
    } finally {
        release()
    }
    const result = await pending
    assert.equal(result.statusCode, 401, result.body)
    assert.doesNotMatch(result.body, /succeeded|申请|executionId/)
    assert.equal((await post("workspaces/api/actions/confirm", confirmed)).statusCode, 401)
    assert.equal(calls.length, 1)
    assert.deepEqual(storage.db.prepare("SELECT state FROM api_dispatch").all(), [{ state: "succeeded" }])
})

test("oversized URLs fail before review and local capacity refusal never locks a workspace", async t => {
    let release!: () => void
    let ready!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const busy = new Promise<void>(resolve => { ready = resolve })
    let count = 0
    const { app, save, source, calls, headers } = await apiFixture(t, async url => {
        if (url === "/list") {
            if (++count === 4) ready()
            await held
        }
        return { items: [] }
    })
    source.operations.push(operation({ id: "post", kind: "write", method: "POST", path: "/post", fields: [],
        inputs: [{ key: "label", location: "query", type: "string" }] }))
    const { id, revisions } = await save()
    const post = (path: string, payload: object) => app.inject({ method: "POST", headers, url: "/api/" + path, payload })
    const saved = await post("workspaces", { version: 2, title: "提交", components: [], queries: [],
        apiActions: [{ id: "act", datasourceId: id, operationId: "post", revision: revisions.post }] })
    const action = { workspaceId: saved.json().id, revision: saved.json().revision, actionId: "act" }
    const prepare = (label: string) => post("workspaces/api/actions/prepare", { ...action, inputs: { label } })
    assert.ok((await prepare("长".repeat(3000))).statusCode >= 400)
    const ticket = (await prepare("ok")).json().ticket
    const reads = Promise.all(Array.from({ length: 4 }, () => post("datasources/api/test", {
        id, source, revision: 1, operationId: "directory", confirmed: true, values: {},
    })))
    try {
        await Promise.race([busy, reads.then(() => assert.fail("reads not held"))])
        const result = await post("workspaces/api/actions/confirm", { ...action, inputs: { label: "ok" }, ticket, confirmed: true })
        assert.equal(result.json().state, "failed", result.body)
        assert.equal((await prepare("ok")).statusCode, 200)
        assert.deepEqual(calls, Array(4).fill("/list"))
    } finally { release(); await reads }
})

test("a dropped response can only be resolved by an explicit acknowledgement without retry", async t => {
    const { app, save, source, calls, headers } = await apiFixture(t, () => undefined)
    const { id, revisions } = await save({ ...source, operations: [operation({ kind: "write", method: "POST", fields: [] })] })
    const doc = { version: 2, title: "申请", queries: [], components: [],
        apiActions: [{ id: "act", datasourceId: id, operationId: "directory", revision: revisions.directory }] }
    const post = (path: string, payload: object) => app.inject({ method: "POST", headers, url: "/api/workspaces" + path, payload })
    const { id: workspaceId, revision } = (await post("", doc)).json()
    const input = { workspaceId, revision, actionId: "act", inputs: {} }
    const { ticket } = (await post("/api/actions/prepare", input)).json()
    const response = await post("/api/actions/confirm", { ...input, ticket, confirmed: true })
    assert.equal(response.json().state, "unknown", response.body)
    assert.equal((await post("/api/actions/prepare", input)).statusCode, 409)
    const resolution = { workspaceId, id: response.json().id, outcome: "succeeded" }
    assert.equal((await post("/api/actions/resolve", resolution)).statusCode, 400)
    assert.equal((await post("/api/actions/resolve", { ...resolution, verified: true })).json().verified, true)
    assert.equal(calls.length, 1)
})
