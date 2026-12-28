import { testAccess } from "../fixtures/native-query.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { existsSync, linkSync, symlinkSync, unlinkSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { sameSqliteFile } from "../../server/datasources/adapters/sqlite.js"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("file identities distinguish adjacent NTFS records above the safe integer range without allowing hard links", () => {
    const left = { dev: 1n, ino: 36591746973534593n }
    const right = { dev: 1n, ino: 36591746973534596n }
    assert.equal(Number(left.ino), Number(right.ino))
    assert.equal(sameSqliteFile(left, right), false)
    assert.equal(sameSqliteFile(left, { ...left }), true)
    assert.equal(sameSqliteFile(left, { ...left, dev: 2n }), false)
    assert.equal(sameSqliteFile({ ...left, ino: 0n }, { ...right, ino: 0n }), false)
})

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
    const fileSchema = (await app.inject({ method: "GET", headers, url: "/api/datasources/" + id + "/schema" })).json()
    const granted = await app.inject({ method: "PUT", headers, url: "/api/datasources/" + id + "/metadata", payload: { ...fileSchema.preferences, access: testAccess(fileSchema.tables), expectedFileRevision: fileSchema.fileRevision } })
    assert.equal(granted.statusCode, 200, granted.body)
    assert.deepEqual(imported.json(), { id, name: "Sales", engine: "file", fileRevision: 1 })
    const path = fileDatasourcePath(storage, id)
    const alias = join(directory, "linked")
    const hardLink = join(directory, "hardlinked.sqlite")
    // Directory junctions exercise realpath aliases without Windows symlink privileges.
    symlinkSync(dirname(path), alias, process.platform === "win32" ? "junction" : "dir")
    linkSync(path, hardLink)
    for (const databasePath of [path, join(alias, basename(path)), hardLink]) {
        const connection = await app.inject({
            method: "POST", url: "/api/datasources", headers,
            payload: { name: "Direct", engine: "sqlite", config: { path: databasePath } },
        })
        assert.equal(connection.statusCode, 400)
    }
    unlinkSync(hardLink)
    const source = await app.inject({ method: "POST", url: "/api/datasources", headers, payload: { name: "Other", engine: "file", config: { path } } })
    assert.equal(source.statusCode, 400)
    const query = { id: "q", datasourceId: id, table: "orders", fields: ["value"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT \"value\" FROM orders" }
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
