import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createDatasourceModule } from "../../server/datasources/module.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { buildAiMetadata } from "../../server/datasources/ai-metadata.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"
import { createFixture } from "./fixture.js"

async function setup(t: TestContext) {
    const { storage, createSqliteFile } = await createFixture(t)
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    t.after(() => sources.close())
    const path = createSqliteFile("active", ["A", "B"])
    const { id } = await sources.create({ name: "local", engine: "sqlite", config: { path } })
    const schema = await sources.describe(id)
    const query = nativeQuery(id, "SELECT id, name FROM records ORDER BY id", "records", ["id", "name"])
    return { sources, id, schema, path, query, createSqliteFile }
}

test("new connections grant the initial readable schema and preserve independent revocations", async t => {
    const { sources, id, schema, query, createSqliteFile } = await setup(t)
    const access = testAccess(schema.tables)
    assert.deepEqual(schema.preferences.access, access)
    assert.deepEqual(buildAiMetadata(schema, schema.preferences, "sqlite", id).tables
        .map(t => t.columns.map(c => c.name)), [["id", "name", "status"]])
    assert.deepEqual(await sources.execute(query), [{ id: 1, name: "A" }, { id: 2, name: "B" }])
    const closed = { version: 3 as const, tables: [] }
    const denied = await sources.updateMetadata(id, { ...schema.preferences, access: closed })
    assert.deepEqual(buildAiMetadata(schema, denied, "sqlite", id).tables, [])
    await assert.rejects(sources.execute(query), { code: "forbidden" })
    const other = await sources.create({ name: "other", engine: "sqlite", config: { path: createSqliteFile("active", ["C"]) } })
    const otherQuery = { ...query, datasourceId: other.id }
    assert.deepEqual(await sources.execute(otherQuery), [{ id: 1, name: "C" }])
    assert.deepEqual((await sources.describe(id)).preferences.access, closed)
    await assert.rejects(sources.execute(query), { code: "forbidden" })
    await sources.updateMetadata(other.id, { ...(await sources.describe(other.id)).preferences, access: closed })
    await sources.updateMetadata(id, { ...denied, access })
    assert.deepEqual(await sources.execute(query), [{ id: 1, name: "A" }, { id: 2, name: "B" }])
    await assert.rejects(sources.execute(otherQuery), { code: "forbidden" })
})

test("a later table or field requires another explicit read grant", async t => {
    const { sources, id, path, schema } = await setup(t)
    await sources.updateMetadata(id, { ...schema.preferences, access: testAccess(schema.tables) })
    const db = new Database(path)
    try { db.exec("ALTER TABLE records ADD COLUMN added INTEGER DEFAULT 8; CREATE VIEW new_view AS SELECT added FROM records") }
    finally { db.close() }
    const after = await sources.describe(id)
    const access = testAccess(after.tables)
    for (const name of ["records", "new_view"]) {
        const query = nativeQuery(id, "SELECT added FROM " + name, name, ["added"])
        await assert.rejects(sources.execute(query), { code: "forbidden" })
    }
    await sources.updateMetadata(id, { ...after.preferences, access })
    const result = await sources.execute(nativeQuery(id, "SELECT added FROM new_view", "new_view", ["added"]))
    assert.deepEqual(result, [{ added: 8 }, { added: 8 }])
})

test("AI can see all readable fields even when only one allows value access", async t => {
    const { sources, id, query, schema } = await setup(t)
    const access = testAccess(schema.tables)
    for (const field of access.tables[0]!.columns) if (field.name === "name") {
        field.allowAiValues = true
        field.permissionOrigin = "user"
    }
    const preferences = await sources.updateMetadata(id, { ...schema.preferences, access })
    const ai = buildAiMetadata(schema, preferences, "sqlite", id)
    assert.deepEqual(ai.tables.map(table => table.columns.map(column => column.name)), [["id", "name", "status"]])
    assert.equal((await sources.execute(query)).length, 2)
    await sources.updateMetadata(id, { ...preferences, access: { version: 3, tables: [] } })
    await assert.rejects(sources.execute(query), { code: "forbidden" })
})
