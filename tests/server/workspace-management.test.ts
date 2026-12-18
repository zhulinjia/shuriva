import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { SessionService } from "../../server/auth/session.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { workspaceSummaryListSchema } from "../../shared/schemas/workspace-summary.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile, storage } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const datasourceId = await createSource(cookie, "orders", createSqliteFile("active", ["first"]))
    const document = documentFor(datasourceId)
    const url = "/api/workspaces"
    const receipt = randomUUID()
    const create = () => app.inject({ method: "POST", url, headers: { ...headers, "idempotency-key": receipt }, payload: document })
    const created = await create()
    assert.equal(created.statusCode, 201, created.body)
    const id: string = created.json().id
    const list = async (trash = false) => {
        const result = await app.inject({ method: "GET", headers, url: trash ? url + "/trash" : url })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(result.headers["cache-control"], "no-store")
        return workspaceSummaryListSchema.parse(result.json())
    }
    const path = url + "/" + id
    const manage = (payload: object) => app.inject({ method: "POST", url: path + "/manage", headers, payload })
    const remove = (revision: number) => app.inject({ method: "DELETE", url: path, headers, payload: { revision } })
    return { app, id, storage, path, headers, manage, list, remove, document, datasourceId, create }
}

test("the write transaction checks the session again before recycling or permanently deleting", async t => {
    const { app, manage, remove, storage, id } = await setup(t)
    const original = SessionService.prototype.isAuthenticated
    const intercepted = t.mock.method(SessionService.prototype, "isAuthenticated", function (this: SessionService, token: string | undefined) {
        if (storage.db.inTransaction) return false
        return original.call(this, token)
    })
    assert.equal((await manage({ action: "trash", revision: 1, organizationRevision: 0 })).statusCode, 401)
    assert.equal((await remove(1)).statusCode, 401)
    intercepted.mock.restore()
    assert.equal(new WorkspaceStore(storage).revision(id), 1)
    assert.equal((await app.inject({ method: "GET", url: "/api/workspaces/trash" })).statusCode, 401)
})

test("favorites and groups use a separate revision and survive edits without altering document history", async t => {
    const { app, path, headers, manage, list, document } = await setup(t)
    const [before] = await list()
    const favorite = { action: "favorite", favorite: true, revision: 1, organizationRevision: 0 }
    const group = { action: "group", group: "  第一组 ", revision: 1, organizationRevision: 1 }
    assert.equal((await app.inject({ method: "POST", url: path + "/manage", headers: WRITE_HEADERS, payload: favorite })).statusCode, 401)
    assert.equal((await manage({ ...favorite, group: "unexpected" })).statusCode, 400)
    assert.deepEqual((await manage(favorite)).json(), { ok: true })
    assert.equal((await manage({ ...group, organizationRevision: 0 })).statusCode, 409)
    assert.equal((await manage({ ...group, group: "x".repeat(61) })).statusCode, 400)
    assert.equal((await manage(group)).statusCode, 200)
    assert.deepEqual(await list(), [{ ...before, favorite: true, group: "第一组", organizationRevision: 2 }])
    const edit = await app.inject({ method: "PUT", url: path, headers, payload: {
        revision: 1, document: { ...document, title: "Updated" },
    } })
    assert.equal(edit.statusCode, 200, edit.body)
    assert.deepEqual(await list(), [{ ...before, updatedAt: edit.json().updatedAt, title: "Updated", revision: 2,
        favorite: true, group: "第一组", organizationRevision: 2 }])
    assert.equal((await manage({ ...group, group: "", organizationRevision: 2 })).statusCode, 409)
    assert.equal((await manage({ ...group, group: "  ", revision: 2, organizationRevision: 2 })).statusCode, 200)
    assert.equal((await list())[0]?.group, undefined)
})

test("trash blocks saved reads, stale changes and receipt replay while preserving the document, references and undo", async t => {
    const { app, path, headers, manage, list, remove, document, datasourceId, create, id, storage } = await setup(t)
    const store = new WorkspaceStore(storage)
    const edit = await app.inject({ method: "PUT", url: path, headers, payload: {
        revision: 1, document: { ...document, title: "Updated" },
    } })
    assert.equal(edit.statusCode, 200, edit.body)
    const trash = { action: "trash", revision: 2, organizationRevision: 0 }
    const query = (revision: number) => app.inject({ method: "POST", url: path + "/query", headers, payload: { revision, componentId: "table" } })
    assert.equal((await manage(trash)).statusCode, 200)
    assert.deepEqual(await list(), [])
    const [trashed] = await list(true)
    assert.ok(trashed?.trashedAt)
    assert.equal(trashed.revision, 3)
    assert.equal(trashed.organizationRevision, 1)
    assert.equal(store.get(id), null)
    assert.equal(store.revision(id), undefined)
    assert.equal(store.usesDatasource(datasourceId), true)
    assert.equal((await create()).statusCode, 409)
    assert.equal((await query(3)).statusCode, 404)
    assert.equal((await app.inject({ method: "GET", url: path + "/versions", headers })).statusCode, 404)
    assert.equal((await manage({ action: "favorite", favorite: true, revision: 3, organizationRevision: 1 })).statusCode, 409)
    assert.equal((await remove(2)).statusCode, 409)
    assert.equal((await manage({ action: "restore", revision: 3, organizationRevision: 1 })).statusCode, 200)
    assert.equal((await remove(3)).statusCode, 409)
    assert.deepEqual(await list(true), [])
    assert.equal((await list())[0]?.revision, 4)
    assert.equal((await query(2)).statusCode, 409)
    assert.equal((await query(4)).statusCode, 200)
    const undo = await app.inject({ method: "PUT", url: path, headers, payload: { history: "undo", revision: 4 } })
    assert.equal(undo.statusCode, 200, undo.body)
    assert.equal(undo.json().document.title, document.title)
    assert.equal((await manage({ ...trash, revision: 5, organizationRevision: 2 })).statusCode, 200)
    assert.equal((await remove(3)).statusCode, 409)
    assert.equal((await remove(6)).statusCode, 200)
    assert.deepEqual(await list(true), [])
    assert.equal(store.usesDatasource(datasourceId), false)
    assert.equal(storage.db.prepare("SELECT 1 FROM workspace_organization WHERE id=?").get(id), undefined)
})
