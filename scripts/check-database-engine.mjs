import assert from "node:assert/strict"
import { join } from "node:path"
import { startMysql, startPostgres, temporaryDirectory } from "./temporary-databases.mjs"
import { createStorage } from "../dist-server/server/storage.js"
import { createApplication } from "../dist-server/server/application.js"
import { querySchema } from "../dist-server/shared/schemas/workspace-query.js"

async function check(engine, bin) {
    const resources = new AsyncDisposableStack()
    try {
        const root = temporaryDirectory(resources)
        const mysql = engine === "mysql"
        const { admin, config } = await (mysql ? startMysql : startPostgres)(resources, root, bin)
        const storage = createStorage(join(root, "app"))
        resources.defer(() => storage.close())
        const app = createApplication(storage)
        resources.defer(app.close)
        await admin.query("CREATE TABLE entries (id INTEGER PRIMARY KEY, code VARCHAR(50) NOT NULL, amount INTEGER NOT NULL)")
        if (mysql) await admin.query("GRANT PROCESS ON *.* TO 'reader'@'127.0.0.1'")
        await admin.query(mysql ? "GRANT SELECT,INSERT,UPDATE,DELETE,TRIGGER ON acceptance.entries TO 'reader'@'127.0.0.1'"
            : "GRANT SELECT,INSERT,UPDATE,DELETE ON entries TO reader")
        const { id: datasourceId } = await app.sources.create({ engine, name: engine, config })
        const schema = await app.sources.describeCatalog(datasourceId)
        assert.equal(schema.catalog.complete, true)
        assert.equal(schema.catalog.baseline, schema.catalog.version)
        const columns = schema.tables.find(t => t.name === "entries").columns
        assert.equal(columns.find(c => c.name === "id").unique, true)
        assert.equal(columns.find(c => c.name === "amount").hasDefault, false)
        await admin.query("CREATE INDEX amount_idx ON entries(amount)")
        const after = await app.sources.describeCatalog(datasourceId)
        assert.deepEqual(after.catalog.changed, ["entries"])
        await app.sources.acceptCatalog(datasourceId, after.catalog.version, () => {})
        const caller = { session: "local-test", assertCurrent() {} }
        const database = app.database
        const grant = { operations: ["insert", "update", "delete"], columns: ["id", "code", "amount"], maxRows: 3 }
        const authorize = async revision => {
            const { snapshot } = await database.grant({ datasourceId, table: "entries" }, caller)
            return database.authorize({ datasourceId, table: "entries", revision, grant, confirmed: true, snapshot }, caller)
        }
        const firstGrant = await authorize(null)
        async function run(sql, count) {
            const preview = await database.prepare({ datasourceId, sql }, caller)
            assert.equal(preview.count, count)
            const approval = { executionId: preview.executionId, token: preview.token, confirmed: true, tableConfirmation: "entries" }
            const result = await database.execute(approval, caller)
            assert.equal(result.state, "succeeded")
            await assert.rejects(database.execute(approval, caller))
        }
        await run("INSERT INTO entries(id, code, amount) VALUES (1,'a',2),(2,'b',4)", 2)
        const query = querySchema.parse({ id: "r", datasourceId, table: "entries", fields: ["id", "position_no"],
            sql: "WITH part AS (SELECT id, amount FROM entries WHERE amount>0) SELECT id, ROW_NUMBER() OVER (ORDER BY amount DESC) AS position_no FROM part ORDER BY position_no" })
        const read = async () => (await app.sources.execute(query)).map(row => Number(row.id))
        assert.deepEqual(await read(), [2, 1])
        await run("UPDATE entries SET amount=9 WHERE id=1", 1)
        assert.deepEqual(await read(), [1, 2])
        if (!mysql) {
            const pending = await database.prepare({ datasourceId, sql: "DELETE FROM entries WHERE id=1" }, caller)
            await admin.query("ALTER TABLE entries ENABLE ROW LEVEL SECURITY")
            await admin.query("CREATE POLICY visible ON entries FOR SELECT TO reader USING (id=1)")
            await admin.query("CREATE POLICY deletable ON entries FOR DELETE TO reader USING (id=2)")
            await assert.rejects(database.prepare({ datasourceId, sql: "DELETE FROM entries" }, caller))
            await assert.rejects(database.execute({
                executionId: pending.executionId, token: pending.token, confirmed: true,
            }, caller))
            await admin.query("ALTER TABLE entries DISABLE ROW LEVEL SECURITY")
            assert.deepEqual(await read(), [1, 2])
            console.log("RLS preflight and policy changes refused")
            const sql = "INSERT INTO entries(id,code) VALUES (3,'c')"
            await admin.query("ALTER TABLE entries ALTER COLUMN amount SET DEFAULT 1")
            await assert.rejects(database.prepare({ datasourceId, sql }, caller))
            const current = await authorize(firstGrant.revision)
            const ticket = await database.prepare({ datasourceId, sql }, caller)
            await admin.query("CREATE FUNCTION public.extra_default() RETURNS integer LANGUAGE SQL AS 'SELECT 4'")
            await admin.query("ALTER TABLE entries ALTER COLUMN amount SET DEFAULT public.extra_default()")
            await assert.rejects(database.prepare({ datasourceId, sql }, caller))
            await assert.rejects(database.execute({
                executionId: ticket.executionId, token: ticket.token, confirmed: true,
            }, caller))
            await admin.query("ALTER TABLE entries ALTER COLUMN amount DROP DEFAULT")
            await authorize(current.revision)
            assert.deepEqual(await read(), [1, 2])
            console.log("Function default and stale INSERT refused")
        }
        const change = await database.prepare({ datasourceId, sql: "DELETE FROM entries WHERE id=2" }, caller)
        await admin.query("UPDATE entries SET code='changed' WHERE id=2")
        await assert.rejects(database.execute({ executionId: change.executionId, token: change.token, confirmed: true }, caller))
        assert.deepEqual(await read(), [1, 2])
        await run("DELETE FROM entries WHERE id=2", 1)
        assert.deepEqual(await read(), [1])
        await admin.query("CREATE TABLE orders (id INTEGER PRIMARY KEY, entry_id INTEGER, state VARCHAR(16))")
        await admin.query("INSERT INTO orders VALUES (1,1,'ready'), (2,2,'ready'), (3,NULL,'ready')")
        await admin.query(mysql ? "GRANT SELECT ON acceptance.orders TO 'reader'@'127.0.0.1'" : "GRANT SELECT ON orders TO reader")
        await app.sources.updateMetadata(datasourceId, { ...schema.preferences, access: { tables: [
            { name: "entries", profile: true, row: { field: "id", value: 1 } },
            { name: "orders", profile: true, row: { field: "state", value: "ready" } },
        ] } })
        const profile = await app.sources.profile(datasourceId, { table: "orders", field: "state" })
        assert.deepEqual(profile.candidates, ["ready"])
        const verified = await app.sources.validateRelation(datasourceId, {
            fromTable: "orders", toTable: "entries", mappings: [{ from: "entry_id", to: "id" }],
        })
        assert.deepEqual(verified, { sampled: 3, matched: 1, unmatched: 1, nulls: 1 })
        if (!mysql) {
            await admin.query("CREATE TABLE private_orders () INHERITS (orders)")
            await admin.query("INSERT INTO private_orders VALUES (4, 1, 'ready')")
            const parent = querySchema.parse({ id: "parent", datasourceId, table: "orders", fields: ["id"] })
            assert.equal((await app.sources.execute(parent)).length, 3)
            assert.equal((await app.sources.execute({ ...parent, sql: "SELECT id FROM orders" })).length, 3)
            assert.equal((await app.sources.profile(datasourceId, { table: "orders", field: "state" })).sampled, 3)
            assert.equal((await app.sources.validateRelation(datasourceId, {
                fromTable: "orders", toTable: "entries", mappings: [{ from: "entry_id", to: "id" }],
            })).sampled, 3)
            await admin.query("CREATE TABLE partitions (id int) PARTITION BY RANGE(id)")
            await admin.query("GRANT SELECT ON partitions TO reader")
            await assert.rejects(app.sources.execute({ ...parent, table: "partitions" }), { code: "forbidden" })
            console.log("PostgreSQL inheritance isolated and partitioned parent denied")
        }
        console.log(engine, "schema, local profiling and scoped relationship OK")
        console.log(engine, "isolated SQL, authorization, INSERT, UPDATE, DELETE, replay, stale snapshot OK")
    } finally {
        await resources.disposeAsync()
    }
}

const [engine, bin] = process.argv.slice(2)
assert.ok(["mysql", "postgresql"].includes(engine) && bin)
await check(engine, bin)
