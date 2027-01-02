import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { ApiSnapshots, prepareEmpty } from "../dist-server/server/datasources/api/snapshot.js"
import { workspaceDocumentSchema } from "../dist-server/shared/schemas/workspace.js"

async function grantRead(sources, id) {
    const { preferences, tables } = await sources.describe(id)
    const access = { version: 3, tables: tables.map(({ name, columns }) => ({
        name, columns: columns.map(column => ({ name: column.name, allowAiValues: false, permissionOrigin: "auto" })),
    })) }
    await sources.updateMetadata(id, { ...preferences, access })
}

// Exercise every SQLite worker entry in a disposable instance, including the grant and receipt path.
async function verifyWrite({ sources, database }, directory) {
    const path = join(directory, "worker-check.sqlite")
    const fixture = new Database(path)
    try {
        fixture.exec("CREATE TABLE records(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO records VALUES(1,'initial')")
        const { id: datasourceId } = await sources.create({ name: "Temporary", engine: "sqlite", config: { path } })
        await grantRead(sources, datasourceId)
        const target = { datasourceId, table: "records" }
        const caller = { session: randomUUID(), assertCurrent() {} }
        const { snapshot } = await database.grant(target, caller)
        const grant = { operations: ["update"], columns: ["name"], maxRows: 1 }
        await database.authorize({ ...target, grant, confirmed: true, revision: null, snapshot }, caller)
        const preview = await database.prepare({ datasourceId, sql: "UPDATE records SET name='approved' WHERE id=1" }, caller)
        const read = () => fixture.prepare("SELECT name FROM records WHERE id=1").pluck().get()
        assert.equal(preview.count, 1)
        assert.equal(read(), "initial")
        const approval = { executionId: preview.executionId, token: preview.token, confirmed: true,
            ...(preview.highRisk && { tableConfirmation: target.table }) }
        assert.equal((await database.execute(approval, caller)).state, "succeeded")
        assert.equal(read(), "approved")
    } finally { fixture.close() }
}

const directory = mkdtempSync(join(tmpdir(), "shuriva-build-check-"))
try {
    const storage = createStorage(directory)
    try {
        const app = createApplication(storage)
        const { fileImports, workspaces } = app
        try {
            const { id } = await fileImports.create({
                name: "Sample",
                files: [{ name: "orders.csv", content: Buffer.from("id\n1\n2\n").toString("base64") }],
                tables: [{ fileIndex: 0, sheet: "orders", table: "orders", mode: "add" }],
            })
            await grantRead(app.sources, id)
            const saved = await workspaces.create(workspaceDocumentSchema.parse({
                version: 3, title: "Orders",
                queries: [{ id: "orders", datasourceId: id, operation: { id: "data.query", version: 2 }, table: "orders", fields: ["id"], sql: "SELECT id FROM orders" }],
                components: [{ type: "count", id: "counter", title: "Total", queryId: "orders" }],
            }))
            assert.deepEqual(await workspaces.query(saved.id, saved.revision, "counter"), [{ count: 2 }])
            const snapshots = new ApiSnapshots(storage)
            try {
                const fields = [{ key: "id", type: "string", path: ["id"] }]
                const query = { sql: "SELECT c0 AS id FROM records", parameters: [] }
                const empty = await prepareEmpty(fields, query)
                const snapshot = snapshots.create(fields)
                assert.deepEqual(empty.columns.map(column => column.name), ["id"])
                await snapshot.append(0, [{ id: "001" }])
                assert.deepEqual(await snapshot.execute(query), [{ id: "001" }])
            } finally { await snapshots.close() }
            await verifyWrite(app, directory)
            console.log("Compiled server imported a CSV, counted both records and verified an approved temporary SQLite update.")
        } finally {
            await app.close()
        }
    } finally {
        storage.close()
    }
} finally {
    rmSync(directory, { recursive: true, force: true })
}
