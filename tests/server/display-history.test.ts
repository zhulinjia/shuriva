import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import {
    matchesVersionRead, VERSION_READ_HEADER, versionPreviewSchema,
    versionQueryPageSchema, versionQueryResultSchema,
} from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const componentId = "table"
const manifest = [{ componentId, field: "name" }]
function versions(sourceId: string) {
    const document = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 2 })
    const columns = [{ field: "name", label: "原始值", hint: "private-text" }]
    const initialDocument = workspaceDocumentSchema.parse({
        ...document, components: [{ ...document.components[0], columns }, { ...document.components[0], id: "other" }],
    })
    return { document, initialDocument }
}

test("historical layout, list, page and totals omit private settings and bind raw rows to each request", async (t) => {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "History", createSqliteFile("active", ["a@auto.test", "b@mail.test", "c"]))
    const headers = { ...WRITE_HEADERS, cookie }
    const created = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: versions(source) })
    assert.equal(created.statusCode, 201, created.body)
    const { id, revision } = created.json<{ id: string; revision: number }>()
    const target = { revision, targetRevision: 0 }
    const body = { ...target, componentId }
    const url = "/api/workspaces/" + id + "/versions/"
    const readId = randomUUID()
    const protocol = { [VERSION_READ_HEADER]: readId }
    const post = (path: string, payload: object, extra: Record<string, string> = protocol) =>
        app.inject({ method: "POST", url: url + path, headers: { ...headers, ...extra }, payload })
    assert.equal((await post("query", body, {})).statusCode, 400)
    assert.equal((await post("query", body, { "x-shuriva-page-info": "total" })).statusCode, 400)
    assert.equal((await post("query", body, { ...protocol, [VERSION_READ_HEADER]: "invalid" })).statusCode, 400)
    assert.equal((await post("query", { ...body, revision: revision + 1 })).statusCode, 409)
    const current = await post("preview", { revision, targetRevision: revision }, {})
    assert.ok(versionPreviewSchema.safeParse(current.json()).success)
    const layout = await post("preview", target, {})
    assert.equal(layout.statusCode, 200, layout.body)
    assert.doesNotMatch(layout.body, /displayPlan|bindingFingerprint|auto\.test|mail\.test|private-text/)
    assert.ok(versionPreviewSchema.safeParse(layout.json()).success)
    const list = await post("query", body)
    assert.equal(list.statusCode, 200, list.body)
    assert.doesNotMatch(list.body, /displayPlan|bindingFingerprint|private-text|ruleId/)
    const original = versionQueryResultSchema.parse(list.json())
    assert.deepEqual(original.rows.map((row) => row.name), ["a@auto.test", "b@mail.test"])
    assert.deepEqual(original.versionDisplay, { ...body, readId })
    const page = { ...protocol, "x-shuriva-page-info": "1" }
    const first = versionQueryPageSchema.parse((await post("query", body, page)).json())
    assert.deepEqual(first, { ...original, hasMore: true })
    const next = versionQueryPageSchema.parse((await post("query", { ...body, params: { offset: 2 } }, page)).json())
    assert.deepEqual(next.rows.map((row) => row.name), ["c"])
    assert.deepEqual(next.versionDisplay, { ...body, readId })
    const sibling = versionQueryPageSchema.parse((await post("query", { ...body, componentId: "other" }, page)).json())
    assert.equal(sibling.versionDisplay.componentId, "other")
    assert.deepEqual((await post("query", body, { ...protocol, "x-shuriva-page-info": "total" })).json(), { total: 3 })
})

test("historical contracts reject unbound fields, hidden source text, stale identities and incomplete row decisions", () => {
    const { initialDocument } = versions(randomUUID())
    const layout = versionLayout(initialDocument)
    assert.ok(versionPreviewSchema.safeParse(layout).success)
    for (const displayColumns of [undefined, [...manifest, ...manifest], [{ componentId, field: "missing" }]]) {
        assert.equal(versionPreviewSchema.safeParse({ ...layout, displayColumns }).success, false)
    }
    const scope = { revision: 4, targetRevision: 0, componentId, readId: randomUUID() }
    const field = { field: "name", marks: ["custom"] }
    const response = { rows: [{ name: "one" }], versionDisplay: scope }
    const { versionDisplay } = versionQueryResultSchema.parse(response)
    assert.ok(matchesVersionRead(versionDisplay, scope))
    for (const changed of [{ revision: 5 }, { componentId: "other" }, { targetRevision: 1 }, { readId: randomUUID() }]) {
        assert.equal(matchesVersionRead(versionDisplay, { ...scope, ...changed }), false)
    }
    for (const columns of [[field, field], [{ ...field, literal: "unsafe" }], ...[[], ["dash", "dash"], ["text"]].map((marks) => [{ ...field, marks }])]) {
        assert.equal(versionQueryResultSchema.safeParse({ ...response, versionDisplay: { ...scope, columns } }).success, false)
    }
    assert.equal(versionQueryPageSchema.safeParse(response).success, false)
    assert.equal(versionQueryResultSchema.safeParse({ ...response, hasMore: false }).success, false)
})
