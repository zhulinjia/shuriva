import assert from "node:assert/strict"
import test from "node:test"
import Database from "better-sqlite3"
import { apiFixture, operation } from "../fixtures/api-origin.js"
import { documentFor } from "./fixture.js"

test("cross-source preflight and confirmation derive values from the same current authorized row", async t => {
    const received: unknown[] = []
    const { app, headers, createSqliteFile, createSource, save, source } = await apiFixture(t, (_path, text) => {
        received.push(JSON.parse(text))
        return { accepted: true }
    })
    const path = createSqliteFile("local", ["one", "two"])
    const dbSource = await createSource(headers.cookie, "内部目录", path)
    const write = operation({ id: "request", method: "POST", path: "/apply", kind: "write", fields: [], result: [],
        inputs: [{ key: "account", type: "string", required: true }, { key: "purpose", type: "string" }] })
    const { id, revisions } = await save({ ...source, operations: [write] })
    const doc = { ...documentFor(dbSource), version: 2,
        apiActions: [{ id: "apply", datasourceId: id, operationId: write.id, revision: revisions.request }] }
    const create = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: doc })
    assert.equal(create.statusCode, 201, create.body)
    const { id: workspaceId, revision } = create.json()
    const post = (name: string, payload: object) => app.inject({ method: "POST", headers,
        url: "/api/workspaces/api/actions/" + name, payload })
    const location = { workspaceId, revision, actionId: "apply" }
    const componentId = "table"
    const select = async () => {
        const result = await post("records", { ...location, componentId })
        assert.equal(result.statusCode, 200, result.body)
        const rows = result.json().rows
        assert.equal(rows.length, 2)
        return rows.find((row: { values: { id: number } }) => row.values.id === 1).rowRef
    }
    const transfer = { componentId, allowed: true, rowRef: await select(), mappings: [{ field: "name", input: "account" }] }
    const form = { ...location, inputs: { purpose: "test" }, transfer }
    for (const bad of [{ ...form, transfer: { ...transfer, allowed: false } },
        { ...form, inputs: { account: "injected" } }, { ...form, transfer: { ...transfer, rowRef: "x".repeat(64) } },
        { ...form, transfer: { ...transfer, mappings: [{ field: "name", input: "other" }] } }]) {
        assert.ok((await post("prepare", bad)).statusCode >= 400)
    }
    const first = await post("prepare", form)
    assert.equal(first.statusCode, 200, first.body)
    assert.equal(first.json().expiresAt, Number(transfer.rowRef.split(".")[0]))
    assert.deepEqual(first.json().values, { account: "one", purpose: "test" })
    const confirm = { ...form, ticket: first.json().ticket, confirmed: true }
    assert.ok((await post("confirm", { ...confirm, transfer: undefined, inputs: first.json().values })).statusCode >= 400)
    assert.ok((await post("confirm", { ...confirm, transfer: { ...transfer, mappings: [{ field: "status", input: "account" }] } })).statusCode >= 400)
    const db = new Database(path)
    try { db.prepare("UPDATE records SET name=? WHERE id=1").run("changed") } finally { db.close() }
    assert.ok((await post("confirm", confirm)).statusCode >= 400)
    assert.deepEqual(received, [])
    transfer.rowRef = await select()
    const refreshed = await post("prepare", form)
    assert.equal(refreshed.json().values.account, "changed")
    const final = { ...form, confirmed: true, ticket: refreshed.json().ticket }
    const submitted = await post("confirm", final)
    assert.equal(submitted.json().state, "succeeded", submitted.body)
    assert.deepEqual((await post("confirm", final)).json(), submitted.json())
    assert.deepEqual(received, [{ account: "changed", purpose: "test" }])
})
