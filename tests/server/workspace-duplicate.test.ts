import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("duplicates are idempotent, revalidate their source and start an independent history", async t => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "Local", createSqliteFile("copy", ["one", "two"]))
    const store = new WorkspaceStore(storage)
    const document = workspaceDocumentSchema.parse(documentFor(id))
    const original = store.create(document)
    const key = randomUUID()
    const copy = (title: string, token = key, from = original.id, extra: object = {}) => app.inject({
        method: "POST", url: "/api/workspaces/" + from + "/duplicate",
        headers: { ...WRITE_HEADERS, cookie, "idempotency-key": token },
        payload: { revision: 1, title, ...extra },
    })
    const [a, b] = await Promise.all([copy("副本"), copy("副本")])
    assert.equal(a.statusCode, 201, a.body)
    assert.equal(b.statusCode, 201, b.body)
    const duplicate = a.json()
    assert.equal(duplicate.id, b.json().id)
    assert.notEqual(original.id, duplicate.id)
    assert.equal(store.summaries().length, 2)
    assert.equal((await copy("不同副本")).statusCode, 409)
    assert.equal((await copy("副本", key, duplicate.id)).statusCode, 409)
    assert.equal((await copy("副本", randomUUID(), original.id, { document })).statusCode, 400)
    assert.equal((await copy("   ", randomUUID())).statusCode, 400)
    assert.deepEqual(store.requireWorkspace(duplicate.id).document, { ...document, title: "副本" })
    store.update(duplicate.id, 1, { ...document, title: "仅副本" })
    assert.equal((await copy("副本")).statusCode, 409)
    assert.deepEqual(store.requireWorkspace(original.id).document, document)
    store.update(original.id, 1, { ...document, title: "仅原件" })
    assert.equal((await copy("旧版本", randomUUID())).statusCode, 409)
    assert.equal(store.requireWorkspace(duplicate.id).document.title, "仅副本")
})
