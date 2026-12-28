import { nativeQuery } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import { setImmediate } from "node:timers/promises"
import { Readable } from "node:stream"
import mysql from "mysql2"
import { Pool } from "pg"
import { createApplication } from "../../server/application.js"
import { createMysqlPool, executeMysql } from "../../server/datasources/adapters/mysql.js"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const config = { host: "localhost", port: 5432, database: "test", schema: "public", user: "reader", password: "", ssl: false }
function postgres(id: string) {
    return { id, name: id, engine: "postgresql" as const, config }
}

function latch() {
    let signal!: () => void
    const wait = new Promise<void>((resolve) => { signal = resolve })
    return { wait, signal }
}

const emptyClient = { query: async () => ({ rows: [] }), release() {} }

test("a connection edited by another application cannot silently reuse the previous pool", async t => {
    const connections: Pool[] = []
    t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
        connections.push(this)
        return emptyClient
    })
    const access = new SourceAccess({ dataDir: "" })
    const source = postgres("same")
    const changed = { ...source, config: { ...source.config, database: "new" } }
    await access.describe(source, false)
    await assert.rejects(access.describe(changed, false), { code: "conflict" })
    assert.equal(connections.length, 1)
    await access.release(source.id)
    await access.describe(changed, false)
    assert.notEqual(connections[0], connections[1])
    await access.close()
})

test("all three read operations check the stored connection before dispatching to a pool", async t => {
    const connect = t.mock.method(Pool.prototype, "connect", async () => emptyClient)
    const access = new SourceAccess({ dataDir: "" })
    t.after(() => access.close())
    const source = postgres("checked")
    const changed = { ...source, config: { ...source.config, database: "changed" } }
    const query = { sql: "SELECT 1", parameters: [] }
    for (const operation of [() => access.describe(changed), () => access.prepare(changed, query), () => access.execute(changed, query)]) {
        await access.describe(source, false)
        const count = connect.mock.callCount()
        await assert.rejects(operation(), { code: "conflict", reason: "workspace_source_changed" })
        assert.equal(connect.mock.callCount(), count)
    }
})

test("each application owns its pools and shutdown joins in-progress releases", async (t) => {
    const connections: Pool[] = []
    t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
        connections.push(this)
        return emptyClient
    })
    const access = new SourceAccess({ dataDir: "" })
    const other = new SourceAccess({ dataDir: "" })
    await access.describe(postgres("first"), false)
    await access.describe(postgres("first"), false)
    await access.describe(postgres("second"), false)
    await other.describe(postgres("first"), false)
    assert.equal(connections[0], connections[1])
    assert.notEqual(connections[0], connections[2])
    assert.notEqual(connections[0], connections[3])

    const first = latch()
    const endings = t.mock.method(Pool.prototype, "end", async function (this: Pool) {
        if (this === connections[0]) await first.wait
        if (this === connections[2]) throw new Error("private-driver-detail")
    })
    const release = access.release("first")
    assert.equal(access.release("first"), release)
    await assert.rejects(access.describe(postgres("first")), { code: "unavailable" })
    const close = access.close()
    assert.equal(access.close(), close)
    let closed = false
    const shutdown = assert.rejects(close, { reason: "datasource_pool_close_failed" }).then(() => { closed = true })
    await assert.rejects(access.describe(postgres("second")), { code: "unavailable" })
    await assert.rejects(access.execute(postgres("third"), { sql: "SELECT 1", parameters: [] }), { code: "unavailable" })
    await setImmediate()
    assert.equal(closed, false)
    first.signal()
    await Promise.all([release, shutdown])
    assert.equal(endings.mock.callCount(), 2)
    await other.describe(postgres("first"), false)
    assert.equal(connections[4], connections[3])
    await other.close()
    assert.equal(endings.mock.callCount(), 3)
})

test("MySQL pools are reused by source and closed independently", async (t) => {
    const open = mysql.createPool
    const ended: string[] = []
    const opens = t.mock.method(mysql, "createPool", (options: mysql.PoolOptions) => {
        const pool = open(options)
        t.mock.method(pool, "getConnection", () => { throw new Error("offline") })
        const end = pool.end.bind(pool)
        t.mock.method(pool, "end", (callback: () => void) => {
            ended.push(options.database!)
            end(callback)
        })
        return pool
    })
    const access = new SourceAccess({ dataDir: "" })
    const source = { ...postgres("a"), engine: "mysql" as const }
    const second = { ...source, id: "b", config: { ...config, database: "second" } }
    await assert.rejects(access.describe(source, false), /offline/)
    await assert.rejects(access.describe(source, false), /offline/)
    await assert.rejects(access.describe(second, false), /offline/)
    assert.equal(opens.mock.callCount(), 2)
    await access.release(source.id)
    assert.deepEqual(ended, ["test"])
    await access.close()
    assert.deepEqual(ended, ["test", "second"])
})

test("MySQL leases its streaming connection from the source pool and releases after rollback", async (t) => {
    const pool = createMysqlPool({ ...postgres("stream"), engine: "mysql" })
    t.after(() => pool.end())
    const events: string[] = []
    const transaction = {
        async query(sql: string) { events.push(sql) },
        async rollback() { events.push("rollback") },
    }
    const statement = { stream: () => Readable.from([{ id: 1 }, { id: 2 }]) }
    const lease = {
        promise: () => transaction,
        execute(options: { sql: string }) {
            events.push(options.sql)
            return statement
        },
        release() { events.push("release") },
    }
    t.mock.method(pool.pool, "getConnection", function (this: mysql.Pool, callback: (error: null, connection: typeof lease) => void) {
        assert.equal(this, pool.pool)
        callback(null, lease)
    })
    const rows = await executeMysql(pool, { sql: "SELECT id FROM records", parameters: [] })
    assert.deepEqual(rows.map((row) => row.id), [1, 2])
    assert.deepEqual(events, ["START TRANSACTION READ ONLY", "SELECT id FROM records", "rollback", "release"])
})

test("deleting a source during schema discovery prevents a query from reopening its pool", async (t) => {
    const { storage } = await createFixture(t)
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const reading = latch()
    const resume = latch()
    const connections = t.mock.method(Pool.prototype, "connect", async () => ({
        async query(sql: string) {
            // Connecting now also takes a full baseline. Pause the subsequent read only.
            if (connections.mock.callCount() > 1 && sql.includes("SELECT c.table_name")) {
                reading.signal()
                await resume.wait
            }
            return { rows: sql.includes("information_schema.columns") && !sql.includes("pg_constraint")
                ? [{ table_name: "records", column_name: "id", data_type: "integer" }]
                : [] }
        },
        release() {},
    }))
    const { id } = await sources.create({ name: "records", engine: "postgresql", config })
    const query = sources.execute(nativeQuery(id, "SELECT id FROM records", "records", ["id"], { limit: 1 }))
    await reading.wait
    await sources.remove(id)
    resume.signal()
    await assert.rejects(query, { code: "not_found" })
    assert.equal(connections.mock.callCount(), 2)
})

test("delete returns committed status and hides driver details when a pool fails to close", async (t) => {
    const { app, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    t.mock.method(Pool.prototype, "connect", async () => emptyClient)
    const created = await app.inject({ method: "POST", url: "/api/datasources", headers, payload: { name: "pg", engine: "postgresql", config } })
    assert.equal(created.statusCode, 201, created.body)
    const { id } = created.json()
    t.mock.method(Pool.prototype, "end", async () => { throw new Error("private-driver-detail") })
    const removed = await app.inject({ method: "DELETE", url: "/api/datasources/" + id, headers })
    assert.equal(removed.statusCode, 503)
    assert.equal(removed.json().code, "datasource_pool_close_failed")
    assert.match(removed.json().error, /已删除/)
    assert.doesNotMatch(removed.body, /private-driver-detail/)
    const list = await app.inject({ method: "GET", url: "/api/datasources", headers })
    assert.equal(list.statusCode, 200)
    assert.ok(!list.json().some((item: { id: string }) => item.id === id))
})
