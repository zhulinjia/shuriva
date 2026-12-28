import assert from "node:assert/strict"
import { join } from "node:path"
import { parseArgs } from "node:util"
import mysql from "mysql2/promise"
import { Client } from "pg"
import { createApplication } from "../dist-server/server/application.js"
import { buildAiMetadata } from "../dist-server/server/datasources/ai-metadata.js"
import { resolveRowsRelation } from "../dist-server/server/datasources/related-rows.js"
import { createStorage } from "../dist-server/server/storage.js"
import { datasourceInputSchema } from "../dist-server/shared/schemas/datasource.js"
import { workspaceDocumentSchema } from "../dist-server/shared/schemas/workspace.js"
import { rotateTemporaryReader, startMysql, startPostgres, temporaryDirectory } from "./temporary-databases.mjs"
import { grantFixture, readFixture } from "./live-fixtures.mjs"
import { verifyFieldControls } from "./verify-field-controls.mjs"
import { verifyTableExports } from "./verify-table-exports.mjs"

const fields = ["id", "origin", "label"]
const label = "O'Hara!_%"
const unavailable = { code: "invalid_input", reason: "workspace_invalid_params" }

async function prepare(sources, engine, { admin, config }) {
    const postgres = engine === "postgresql"
    await admin.query("CREATE TABLE records (id INTEGER PRIMARY KEY, origin VARCHAR(20) NOT NULL, label VARCHAR(80) NOT NULL)")
    await admin.query("CREATE TABLE restricted_records (id INTEGER PRIMARY KEY)")
    // ID 0 matches the text but fails the fixed filter. The controls must also treat !, _ and % literally.
    const insert = postgres ? "INSERT INTO records VALUES ($1, $2, $3)" : "INSERT INTO records VALUES (?, ?, ?)"
    const labels = [label, label, "O'Hara!X%", label, label, "O'Hara!_X", ...(postgres ? [] : [label])]
    for (const [id, value] of labels.entries()) {
        const parameters = [id, engine, value]
        if (postgres) await admin.query(insert, parameters)
        else await admin.execute(insert, parameters)
    }
    await admin.query(postgres ? "GRANT SELECT ON records TO reader" : "GRANT SELECT ON acceptance.records TO 'reader'@'127.0.0.1'")

    const reader = postgres ? new Client(config) : await mysql.createConnection(config)
    try {
        if (postgres) await reader.connect()
        const denied = { code: postgres ? "42501" : "ER_TABLEACCESS_DENIED_ERROR" }
        await assert.rejects(reader.query("INSERT INTO records VALUES (100, 'invalid', 'invalid')"), denied)
        await assert.rejects(reader.query("SELECT id FROM restricted_records"), denied)
    } finally {
        await reader.end()
    }

    const source = await sources.create(datasourceInputSchema.parse({ engine, name: engine, config }))
    const { tables, warnings, preferences } = await sources.describe(source.id)
    assert.deepEqual(warnings, [])
    assert.deepEqual(tables.map(({ name }) => name), ["records"])
    assert.deepEqual(tables[0].columns.map(({ name }) => name), fields)
    assert.equal(tables[0].columns[0].primaryKeyPosition, 1)
    assert.equal(preferences.revision, 0)
    assert.deepEqual(preferences.access, { version: 3, tables: [
        { name: "records", columns: fields.map(name => ({ name, allowAiValues: false, permissionOrigin: "auto" })) },
    ] })
    const deniedQuery = readFixture({ id: engine, datasourceId: source.id, table: "restricted_records", fields: ["id"], sql: "SELECT id FROM restricted_records" })
    await assert.rejects(sources.execute(deniedQuery), unavailable)
    console.log(engine, "allowed schema and primary key verified, reads of restricted table and INSERT denied")
    return source
}

async function verifyRotation(connections, source, server) {
    const { id, engine } = source
    const details = connections.details(id)
    assert.ok(!Object.hasOwn(details.connection.config, "password"))
    assert.ok((await connections.test(id, details)).canSave)
    await rotateTemporaryReader(server)
    // A test on the old pool would still succeed with the revoked password.
    await assert.rejects(connections.test(id, details))
    await assert.rejects(connections.save(id, details))
    assert.deepEqual(connections.details(id), details)
    const update = structuredClone(details)
    update.connection.config.password = server.config.password
    assert.ok((await connections.test(id, update)).canSave)
    assert.deepEqual(connections.details(id), details)
    await connections.save(id, update)
    const saved = connections.details(id)
    assert.notEqual(saved.revision, details.revision)
    assert.ok(!Object.hasOwn(saved.connection.config, "password"))
    assert.ok((await connections.test(id, saved)).canSave)
    await assert.rejects(connections.save(id, update))
    console.log(engine, "new credentials verified, stale save refused and previous bindings retained")
}

function documentFor(sources) {
    const pageFilters = [{ id: "label", label: "Label", field: "label", valueType: "text", operator: "contains" }]
    return workspaceDocumentSchema.parse({
        version: 2,
        title: "Live databases",
        queries: sources.map(({ id, engine }) => readFixture({
            id: engine, datasourceId: id, table: "records", fields, limit: 2,
            sql: "SELECT id, origin, label FROM records WHERE id > 0", identity: "id",
        })),
        components: sources.flatMap(({ engine }) => [
            {
                id: "table_" + engine, type: "table", title: engine, queryId: engine,
                pageFilters,
            },
            {
                id: "count_" + engine, type: "count", title: engine, queryId: engine,
                pageFilters,
            },
        ]),
    })
}

async function verify(read, origin, ids) {
    const table = "table_" + origin
    const controls = { label }
    const params = (direction, offset) => ({ controls, orderBy: { field: "id", direction }, offset })
    const [first, last, ascending, empty, count] = await Promise.all([
        read(table, params("desc", 0)),
        read(table, params("desc", 2)),
        read(table, params("asc", 0)),
        read(table, { controls: { label: "O'Hara absent" } }),
        read("count_" + origin, { controls }),
    ])
    const expected = (pageIds, hasMore) => ({ rows: pageIds.map((id) => ({ id, origin, label })), hasMore })
    assert.deepEqual(first, expected(ids.slice(0, 2), true))
    assert.deepEqual(last, expected(ids.slice(2), false))
    assert.deepEqual(ascending, expected(ids.toReversed().slice(0, 2), true))
    assert.deepEqual(empty, expected([], false))
    // pg returns COUNT(*) as int8 text. mysql2 returns safe counts as numbers.
    assert.deepEqual(count, { rows: [{ count: origin === "postgresql" ? String(ids.length) : ids.length }] })
    console.log(origin, "quoted literal filter, ascending and descending pages, empty result and filtered count", ids.length)
}

async function verifyDistinct(sources, { engine, id }, signal) {
    const query = readFixture({
        id: "unique", datasourceId: id, table: "records", fields: ["origin", "label"], limit: 1,
        sql: "SELECT DISTINCT origin, label FROM records WHERE id < 5 AND origin = :source ORDER BY label", parameters: { source: engine },
    })
    await sources.prepareRead(query, signal)
    const options = { pageInfo: true, signal }
    const first = await sources.execute(query, "rows", options)
    const next = await sources.execute({ ...query, offset: 1 }, "rows", options)
    assert.equal(first.length, 2) // One visible row plus the next distinct item.
    assert.deepEqual(new Set(first.map((row) => row.label)), new Set([label, "O'Hara!X%"]))
    assert.ok(first.every((row) => row.origin === engine && !Object.hasOwn(row, "id")))
    assert.deepEqual(next, first.slice(1))
    assert.deepEqual(await sources.execute({ ...query, offset: 2 }, "rows", options), [])
    assert.equal(Number((await sources.execute(query, "count", { signal }))[0].count), 2)
    console.log(engine, "distinct projection filtered and paged before delivery")
}

async function verifyAggregates(sources, { id, engine }, { admin }, signal) {
    await admin.query("CREATE TABLE units (id INTEGER PRIMARY KEY, region VARCHAR(20) NOT NULL)")
    await admin.query(`CREATE TABLE sales (
        id INTEGER PRIMARY KEY, unit_id INTEGER, amount INTEGER, happened_at TIMESTAMP NOT NULL,
        FOREIGN KEY (unit_id) REFERENCES units(id)
    )`)
    await admin.query("INSERT INTO units VALUES (1, 'East'), (2, 'West')")
    await admin.query(`INSERT INTO sales VALUES
        (1, 1, 10, '2026-01-01 08:00:00'), (2, 1, 20, '2026-01-01 12:00:00'),
        (3, 2, 80, '2026-01-01 18:00:00'), (4, 1, 30, '2026-01-02 08:00:00'),
        (5, NULL, 99, '2026-01-02 08:00:00'), (6, 1, 7, '2026-01-03 08:00:00')`)
    for (const table of ["units", "sales"]) {
        await admin.query(engine === "postgresql"
            ? `GRANT SELECT ON ${table} TO reader`
            : `GRANT SELECT ON acceptance.${table} TO 'reader'@'127.0.0.1'`)
    }
    await grantFixture(sources, id, ["records", "sales", "units"])
    const schema = await sources.describe(id, signal)
    const metadata = buildAiMetadata(schema, schema.preferences, engine, id)
    const relation = metadata.relations.find(({ fromTable }) => fromTable === "sales")
    assert.ok(relation?.id, "the live primary-key relation must be visible")
    const query = readFixture({
        id: "grouped", datasourceId: id, table: "sales", fields: ["day", "area", "total", "events"], limit: 1,
        sql: `SELECT DATE(s.happened_at) AS day, u.region AS area, SUM(s.amount) AS total, COUNT(s.id) AS events
            FROM sales s LEFT JOIN units u ON s.unit_id = u.id WHERE u.region = :area
            GROUP BY DATE(s.happened_at), u.region HAVING SUM(s.amount) >= 30 ORDER BY total DESC, day ASC`,
        parameters: { area: "East" },
    })
    await sources.prepareRead(query, signal)
    const matches = await sources.execute(readFixture({
        id: "matched", datasourceId: id, table: "sales", fields: ["id", "area", "matched"], limit: 2,
        sql: `SELECT s.id, u.region AS area, CASE WHEN u.id IS NULL THEN 0 ELSE 1 END AS matched
            FROM sales s LEFT JOIN units u ON s.unit_id = u.id WHERE s.id >= 5 ORDER BY s.id ASC`,
    }), "rows", { signal })
    assert.deepEqual(matches.map((row) => [row.area, Number(row.matched)]), [[null, 0], ["East", 1]])
    const page = await sources.execute(query, "rows", { signal, pageInfo: true })
    assert.deepEqual(page.map(({ day, area, total, events }) => [day, area, Number(total), Number(events)]), [
        ["2026-01-01", "East", 30, 2], ["2026-01-02", "East", 30, 1],
    ])
    assert.deepEqual(await sources.execute({ ...query, offset: 1 }, "rows", { signal }), page.slice(1))
    assert.equal(Number((await sources.execute({ ...query, offset: 1 }, "count", { signal }))[0].count), 2)
    console.log(engine, "foreign key, date grouping, WHERE and HAVING, aggregate ordering and derived count verified")
    await verifyRelatedRows(sources, { id, engine }, admin, schema.tables, metadata.relations, relation.id, signal)
}

async function verifyRelatedRows(sources, { id, engine }, admin, tables, relations, relationId, signal) {
    const mapping = resolveRowsRelation(id, engine, tables, relations, relationId)
    assert.ok(mapping)
    const parent = {
        relationId, mappingFingerprint: mapping.mappingFingerprint, key: 1,
        query: readFixture({
            id: "units", datasourceId: id, table: "units", fields: ["id", "region"], identity: "id",
            sql: "SELECT id, region FROM units WHERE region = :area", parameters: { area: "East" },
        }),
    }
    const child = readFixture({
        id: "sales", datasourceId: id, table: "sales", fields: ["id", "amount", "unit_id", "happened_at"], identity: "id", limit: 2,
        sql: "SELECT id, amount, unit_id, happened_at FROM sales WHERE amount >= 10 ORDER BY happened_at DESC, id DESC",
    })
    const read = (constraint, offset = 0) => sources.execute({ ...child, offset }, "rows", {
        parent: constraint, pageInfo: true, signal,
    })
    const rows = await read(parent)
    assert.deepEqual(rows.map(({ id, amount }) => [id, amount]), [[4, 30], [2, 20], [1, 10]])
    assert.deepEqual(await read(parent, 2), rows.slice(2))
    assert.deepEqual(await read({ ...parent, key: 2 }), []) // The parent filter excludes this valid foreign key.
    assert.deepEqual(await read({ ...parent, key: 999 }), [])
    await assert.rejects(read({ ...parent, key: "1" }), { reason: "workspace_invalid_params" })
    await assert.rejects(read({ ...parent, mappingFingerprint: "x".repeat(43) }), { reason: "workspace_relation_unavailable" })
    await admin.query(engine === "postgresql"
        ? "REVOKE SELECT ON units FROM reader"
        : "REVOKE SELECT ON acceptance.units FROM 'reader'@'127.0.0.1'")
    await assert.rejects(read(parent), { code: "forbidden" })
    console.log(engine, "related rows respect both filters, parent key, order, pagination, mapping and revoked parent access")
}

async function verifyTableRuntime(sources, workspaces, source, admin, signal) {
    const { id, engine } = source
    await admin.query("CREATE TABLE precise_events (id INTEGER PRIMARY KEY, stamp TIMESTAMP(6), amount DECIMAL(22,6), code BIGINT, label VARCHAR(20))")
    await admin.query(`INSERT INTO precise_events VALUES
        (1, '2026-01-01 08:00:00.123450', 9007199254740993.123450, 9007199254740993, 'sale%'),
        (2, '2026-01-01 08:00:00.123451', 9007199254740993.123451, 9007199254740994, 'sale%'),
        (3, NULL, NULL, NULL, 'sale%'),
        (4, NULL, NULL, NULL, 'other'),
        (5, NULL, NULL, NULL, 'sale%')`)
    await admin.query(engine === "postgresql" ? "GRANT SELECT ON precise_events TO reader"
        : "GRANT SELECT ON acceptance.precise_events TO 'reader'@'127.0.0.1'")
    await grantFixture(sources, id, ["records", "precise_events"])
    const saved = await workspaces.create(workspaceDocumentSchema.parse({
        version: 2, title: "Table runtime",
        queries: [readFixture({ id: "q", datasourceId: id, table: "precise_events", fields: ["id", "stamp", "amount", "code", "label"],
            sql: "SELECT id, stamp, amount, code, label FROM precise_events WHERE id < 5", identity: "id", limit: 1 })],
        components: [{ id: "t", title: "Events", type: "table", queryId: "q" }],
    }))
    const search = { fields: ["label"], value: "%" }
    const read = (table) => workspaces.queryResult(saved.id, saved.revision, "t", { table: { search, ...table } },
        { sessionScope: "live", pageInfo: true, signal })
    const total = await workspaces.queryResult(saved.id, saved.revision, "t", { table: { search } },
        { sessionScope: "live", tableTotal: true, signal })
    assert.equal(Number(total.rows[0].count), 3)
    const page = await read({ pageSize: 2, sorts: [{ field: "label", direction: "asc" }, { field: "id", direction: "desc" }] })
    assert.deepEqual(page.rows.map((row) => row.id), [3, 2])
    assert.equal(page.hasMore, true)
    for (const [field, value] of [
        ["stamp", "2026-01-01 08:00:00.123451"], ["amount", "9007199254740993.123451"], ["code", "9007199254740994"],
    ]) {
        for (const rule of [{ field, operator: "eq", exact: true, values: [value] }, { field, operator: "isNull" }]) {
            const result = await read({ where: { join: "and", groups: [{ join: "and", rules: [rule] }] } })
            assert.deepEqual(result.rows.map((row) => row.id), [rule.operator === "eq" ? 2 : 3])
            assert.equal(result.hasMore, false)
        }
    }
    console.log(engine, "Table search, filtered total, multi-sort, pagination and precise timestamp, decimal, bigint and null filters verified")
}

async function check() {
    // Fresh MySQL data directories have no named time-zone tables. Run this
    // disposable process with the same calendar on every host.
    process.env.TZ = "UTC"
    const { values } = parseArgs({ options: {
        "pg-bin": { type: "string" }, "mysql-bin": { type: "string" }, "table-only": { type: "boolean" },
    } })
    if (values["table-only"]) assert.ok(values["pg-bin"] || values["mysql-bin"], "Specify a temporary database tool directory")
    else assert.ok(values["pg-bin"] && values["mysql-bin"], "Specify --pg-bin=<directory> --mysql-bin=<directory>")
    await using resources = new AsyncDisposableStack()
    // Finish the current operation, then stop both servers before exiting.
    const controller = new AbortController()
    const interrupt = () => controller.abort()
    for (const signal of ["SIGINT", "SIGTERM"]) {
        process.on(signal, interrupt)
        resources.defer(() => process.off(signal, interrupt))
    }
    const root = temporaryDirectory(resources)
    if (values["table-only"]) {
        const storage = createStorage(join(root, "app"))
        resources.defer(() => storage.close())
        const { sources, workspaces } = createApplication(storage)
        resources.defer(() => sources.close())
        for (const [engine, bin, start] of [["postgresql", values["pg-bin"], startPostgres], ["mysql", values["mysql-bin"], startMysql]]) {
            if (!bin) continue
            controller.signal.throwIfAborted()
            const server = await start(resources, root, bin)
            const source = await prepare(sources, engine, server)
            await verifyTableRuntime(sources, workspaces, source, server.admin, controller.signal)
            await verifyFieldControls(sources, workspaces, source, server.admin, controller.signal)
        }
        return
    }
    const postgres = await startPostgres(resources, root, values["pg-bin"])
    controller.signal.throwIfAborted()
    const mysqlServer = await startMysql(resources, root, values["mysql-bin"])
    controller.signal.throwIfAborted()
    const storage = createStorage(join(root, "app"))
    resources.defer(() => storage.close())
    const { sources, workspaces, connections, tableExports } = createApplication(storage)
    resources.defer(() => sources.close())
    const a = await prepare(sources, "postgresql", postgres)
    const b = await prepare(sources, "mysql", mysqlServer)
    const saved = await workspaces.create(documentFor([a, b]))
    await verifyRotation(connections, a, postgres)
    await verifyRotation(connections, b, mysqlServer)
    controller.signal.throwIfAborted()
    await verifyDistinct(sources, a, controller.signal)
    await verifyDistinct(sources, b, controller.signal)
    await verifyAggregates(sources, a, postgres, controller.signal)
    await verifyAggregates(sources, b, mysqlServer, controller.signal)
    await verifyTableRuntime(sources, workspaces, a, postgres.admin, controller.signal)
    await verifyTableRuntime(sources, workspaces, b, mysqlServer.admin, controller.signal)
    await verifyFieldControls(sources, workspaces, a, postgres.admin, controller.signal)
    await verifyFieldControls(sources, workspaces, b, mysqlServer.admin, controller.signal)
    async function read(component, params) {
        const options = { sessionScope: "live", pageInfo: true, signal: controller.signal }
        const result = await workspaces.queryResult(saved.id, saved.revision, component, params, options)
        return JSON.parse(JSON.stringify(result))
    }
    await Promise.all([verify(read, "postgresql", [4, 3, 1]), verify(read, "mysql", [6, 4, 3, 1])])
    await verifyTableExports(tableExports, saved, "postgresql", label, [4, 3, 1], controller.signal)
    await verifyTableExports(tableExports, saved, "mysql", label, [6, 4, 3, 1], controller.signal)

    controller.signal.throwIfAborted()
    await postgres.admin.query("REVOKE SELECT ON records FROM reader")
    const [, isolated] = await Promise.all([
        assert.rejects(read("table_postgresql"), { code: "forbidden" }),
        read("count_mysql"),
    ])
    assert.deepEqual(isolated, { rows: [{ count: 6 }] })
    console.log("PostgreSQL access revoked, MySQL remained available in the same workspace.")
}

await check()
console.log("Temporary servers stopped and test directory removed.")
