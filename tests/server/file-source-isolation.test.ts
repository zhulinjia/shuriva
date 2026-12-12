import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { existsSync, linkSync, symlinkSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("file import uses the authenticated Community boundary and only exposes managed source IDs", async (t) => {
    const { app, directory, storage, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const files = [{ name: "orders.csv", content: Buffer.from("id,value\n1,88\n").toString("base64") }]
    const create = { name: "Sales", files, tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }] }
    for (const url of ["/api/file-import/preview", "/api/file-import", `/api/datasources/${randomUUID()}/file-relations/preview`]) {
        assert.equal((await app.inject({ method: "POST", url, headers: WRITE_HEADERS, payload: { files } })).statusCode, 401)
        assert.equal((await app.inject({ method: "POST", url, headers: { cookie }, payload: { files } })).statusCode, 403)
    }
    const imported = await app.inject({ method: "POST", url: "/api/file-import", headers, payload: create })
    assert.equal(imported.statusCode, 201, imported.body)
    const { id } = imported.json<{ id: string }>()
    assert.deepEqual(imported.json(), { id, name: "Sales", engine: "file", fileRevision: 1 })
    const path = fileDatasourcePath(storage, id)
    const alias = join(directory, "linked.sqlite")
    const hardLink = join(directory, "hardlinked.sqlite")
    symlinkSync(path, alias)
    linkSync(path, hardLink)
    for (const databasePath of [path, alias, hardLink]) {
        const connection = await app.inject({
            method: "POST", url: "/api/datasources", headers,
            payload: { name: "Direct", engine: "sqlite", config: { path: databasePath } },
        })
        assert.equal(connection.statusCode, 400)
    }
    unlinkSync(hardLink)
    const source = await app.inject({ method: "POST", url: "/api/datasources", headers, payload: { name: "Other", engine: "file", config: { path } } })
    assert.equal(source.statusCode, 400)
    const query = { id: "q", datasourceId: id, table: "orders", fields: ["value"] }
    const document = { version: 2, title: "Sales", queries: [query], components: [{ id: "c", type: "table", title: "Orders", queryId: "q" }] }
    const workspace = await app.inject({ method: "POST", url: "/api/workspaces", headers, payload: document })
    assert.equal(workspace.statusCode, 201, workspace.body)
    const remove = () => app.inject({ method: "DELETE", url: `/api/datasources/${id}`, headers })
    assert.equal((await remove()).statusCode, 409)
    assert.equal(existsSync(path), true)
    await app.inject({ method: "DELETE", url: `/api/workspaces/${workspace.json<{ id: string }>().id}`, headers, payload: { revision: 1 } })
    assert.equal((await remove()).statusCode, 200)
    assert.equal(existsSync(path), false)
})
