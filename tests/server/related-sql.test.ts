import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import type { Datasource, ParentConstraint, TableInfo } from "../../server/datasources/contracts.js"
import { groupColumns } from "../../server/datasources/metadata.js"
import { compileQuery, getQueryRelations, type QueryRelation } from "../../server/datasources/query.js"
import { normalizeParentKey, resolveRowsRelation } from "../../server/datasources/related-rows.js"
import { querySchema, WORKSPACE_ROW_KEY_MAX_LENGTH } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { createFixture } from "./fixture.js"
import { testAccess } from "../fixtures/native-query.js"

const unavailable = { reason: "workspace_relation_unavailable" }
const key = "A'!_%"

test("SQLite restricts related rows to the parent key and both filters, and rejects a saved ID after remapping", async (t) => {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "maintenance.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE devices (serial TEXT COLLATE NOCASE NOT NULL PRIMARY KEY, name TEXT, active INTEGER);
            CREATE VIRTUAL TABLE device_notes USING fts5(serial, note);
            INSERT INTO device_notes VALUES ('B', 'tested');
            CREATE TABLE repairs (
                id INTEGER PRIMARY KEY, device TEXT REFERENCES devices(serial), backup TEXT, approved INTEGER, created INTEGER
            );
            INSERT INTO devices VALUES ('A''!_%', 'Twin', 1), ('B', 'Twin', 1), ('C', 'Hidden', 0), ('D', 'Twin', 1);
            INSERT INTO repairs VALUES
                (1, 'a''!_%', 'B', 1, 10), (2, 'A''!_%', 'B', 1, 20), (3, 'A''!_%', NULL, 0, 30),
                (4, 'B', 'A''!_%', 1, 40), (5, 'C', 'B', 1, 50), (6, NULL, NULL, 1, 60);
        `)
    } finally {
        db.close()
    }
    const { sources } = createApplication(storage)
    try {
        const { id } = await sources.create({ name: "maintenance", engine: "sqlite", config: { path } })
        const initial = await sources.describe(id)
        await assert.rejects(sources.updateMetadata(id, { ...initial.preferences, access: testAccess(initial.tables) }),
            { code: "forbidden" })
        await sources.updateMetadata(id, { ...initial.preferences, access: testAccess(initial.tables.filter(t => t.kind === "table")) })
        const schema = await sources.describe(id)
        // SQLite reports both virtual and shadow tables as tables in sqlite_schema.
        assert.equal(schema.tables.find(({ name }) => name === "device_notes")?.kind, "unknown")
        assert.equal(schema.tables.find(({ name }) => name === "device_notes_data")?.kind, "unknown")
        const notes = querySchema.parse({
            id: "notes",
            datasourceId: id,
            table: "device_notes",
            fields: ["note"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT note FROM device_notes",
        })
        await assert.rejects(sources.execute(notes), { code: "forbidden" })
        const relations = getQueryRelations(schema.tables, [], "sqlite", id)
        const relationId = relations[0]?.id
        assert.ok(relationId)
        const mapping = resolveRowsRelation(id, "sqlite", schema.tables, relations, relationId)
        assert.equal(mapping?.keyType, "text")
        const parent: ParentConstraint = {
            relationId, key, mappingFingerprint: mapping.mappingFingerprint,
            query: querySchema.parse({
                id: "parent", datasourceId: id, table: "devices", fields: ["serial", "name"],
                operation: queryOperation, identity: "serial", inputs: ["name"],
                sql: "SELECT serial, name FROM devices WHERE active = :active AND name LIKE :name",
                parameters: { active: 1, name: "%Tw%" },
            }),
        }
        const child = querySchema.parse({
            id: "child",
            datasourceId: id,
            table: "repairs",
            fields: ["id", "created"],
            limit: 1,
            filters: [],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT id, created FROM repairs WHERE approved = :p0 ORDER BY created DESC",
            identity: "id",
            parameters: {"p0":1},
        })
        const read = (constraint: ParentConstraint, offset = 0) =>
            sources.execute({ ...child, offset }, "rows", { parent: constraint, pageInfo: true })
        assert.deepEqual(await read(parent), [{ id: 2, created: 20 }, { id: 1, created: 10 }])
        assert.deepEqual(await read(parent, 1), [{ id: 1, created: 10 }])
        assert.deepEqual(await read({ ...parent, key: "B" }), [{ id: 4, created: 40 }])
        for (const value of ["C", "D", "unknown", "x' OR TRUE --"]) assert.deepEqual(await read({ ...parent, key: value }), [])
        const wrongName = { field: "name", operator: "eq" as const, value: "Other" }
        assert.deepEqual(await read({ ...parent, query: { ...parent.query, filters: [wrongName] } }), [])

        const saved = {
            id: randomUUID(), description: "", fromTable: "repairs", toTable: "devices", mappings: [{ from: "device", to: "serial" }],
        }
        const preferences = await sources.updateMetadata(id, { ...schema.preferences, relations: [saved] })
        const savedRelations = getQueryRelations(schema.tables, preferences.relations, "sqlite", id)
        const selected = resolveRowsRelation(id, "sqlite", schema.tables, savedRelations, saved.id)
        assert.ok(selected)
        const constraint = { ...parent, relationId: saved.id, mappingFingerprint: selected.mappingFingerprint }
        assert.deepEqual(await read(constraint), [{ id: 2, created: 20 }, { id: 1, created: 10 }])
        await sources.updateMetadata(id, {
            ...preferences, relations: [{ ...saved, mappings: [{ from: "backup", to: "serial" }] }],
        })
        await assert.rejects(read(constraint), unavailable)
        await assert.rejects(sources.execute(child, "rows", {
            parent: constraint, prepared: { id, schema: { ...schema, preferences } },
        }), { reason: "workspace_source_changed" })
    } finally {
        await sources.close()
    }
})

test("SQLite resolves only ASCII case variants in foreign keys and rejects colliding BLOB display keys", async (t) => {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "identifiers.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE "ÄParent" ("ÄKey" TEXT NOT NULL PRIMARY KEY);
            CREATE TABLE "äParent" ("ÄKey" TEXT UNIQUE, "äKey" TEXT NOT NULL PRIMARY KEY);
            CREATE TABLE children (
                id INTEGER PRIMARY KEY, "ÄLink" TEXT, "äLink" TEXT,
                FOREIGN KEY ("äLINK") REFERENCES "äPARENT" ("äKEY")
            );
            INSERT INTO "ÄParent" VALUES ('A'), ('B');
            INSERT INTO "äParent" VALUES ('X', 'A'), ('Y', 'B'), ('blob', X'01'), ('text', '[二进制 · 1 字节]');
            INSERT INTO children VALUES (1, 'B', 'A'), (2, 'A', 'B'), (3, NULL, X'01'), (4, NULL, '[二进制 · 1 字节]');
        `)
        assert.deepEqual(db.prepare('SELECT id FROM children WHERE "äLink" = ?').all(Buffer.from([1])), [{ id: 3 }])
        assert.deepEqual(db.prepare('SELECT id FROM children WHERE "äLink" = ?').all("[二进制 · 1 字节]"), [{ id: 4 }])
    } finally {
        db.close()
    }
    const { sources } = createApplication(storage)
    try {
        const { id } = await sources.create({ name: "identifiers", engine: "sqlite", config: { path } })
        const { tables, preferences } = await sources.describe(id)
        await sources.updateMetadata(id, { ...preferences, access: testAccess(tables) })
        const relations = getQueryRelations(tables, [], "sqlite", id)
        const relationId = relations[0]?.id
        assert.ok(relationId)
        const binding = resolveRowsRelation(id, "sqlite", tables, relations, relationId)
        assert.equal(binding?.parentTable, "äParent")
        assert.equal(binding.keyField, "äKey")
        assert.equal(binding.childField, "äLink")
        const query = querySchema.parse({
            id: "parent",
            datasourceId: id,
            table: "äParent",
            fields: ["ÄKey", "äKey"],
            identity: "äKey",
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT \"ÄKey\", \"äKey\" FROM \"äParent\"",
        })
        const child = querySchema.parse({
            id: "child",
            datasourceId: id,
            table: "children",
            fields: ["id"],
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT id FROM children",
            identity: "id",
        })
        const read = (key: string) => sources.execute(child, "rows", {
            parent: { query, key, relationId, mappingFingerprint: binding.mappingFingerprint },
        })
        assert.deepEqual(await read("A"), [{ id: 1 }])
        assert.deepEqual(await read("B"), [{ id: 2 }])
        const rows = await sources.execute(query)
        const marker = "[二进制 · 1 字节]"
        const collisions = rows.filter((row) => row["äKey"] === marker)
        assert.deepEqual(collisions.map((row) => row["ÄKey"]).sort(), ["blob", "text"])
        await assert.rejects(read(marker), { reason: "workspace_invalid_params" })
    } finally {
        await sources.close()
    }
})

const id = randomUUID()
const relationId = randomUUID()
const customer: TableInfo = {
    name: "customers", kind: "table",
    columns: [{ name: "id", type: "integer", nullable: false, primaryKeyPosition: 1 }, { name: "label", type: "text" }],
}
const orders: TableInfo = {
    name: "orders", kind: "table",
    columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1 }, { name: 'payer"id', type: "integer" }, { name: "status", type: "text" },
    ],
}
const relation: QueryRelation = {
    id: relationId, source: "user", fromTable: "orders", toTable: "customers", mappings: [{ from: 'payer"id', to: "id" }],
}
const tables = [orders, customer]
const sqlite: Datasource = { id, engine: "sqlite", config: { path: ":memory:" }, name: "local" }
const child = querySchema.parse({
    id: "orders",
    datasourceId: id,
    table: "orders",
    fields: ["id"],
    limit: 3,
    offset: 3,
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT id FROM orders WHERE status = :p0 ORDER BY id DESC",
    identity: "id",
    parameters: {"p0":"paid"},
})
function constraint(source: Datasource): ParentConstraint {
    const binding = resolveRowsRelation(id, source.engine, tables, [relation], relationId)
    assert.ok(binding)
    assert.match(binding.mappingFingerprint, /^[\w-]{43}$/)
    return {
        relationId, mappingFingerprint: binding.mappingFingerprint, key: 7,
        query: querySchema.parse({
            id: "customers", datasourceId: id, table: "customers", fields: ["id", "label"],
            operation: queryOperation, identity: "id", inputs: ["label"],
            sql: "SELECT id, label FROM customers WHERE id IS NOT NULL",
            filters: [{ field: "label", operator: "contains", value: key }],
        }),
    }
}

test("all SQL dialects qualify the correlated columns and bind parent, key and child values in statement order", () => {
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const postgres: Datasource = { ...sqlite, engine: "postgresql", config: { ...config, port: 5432, schema: 'shop"one' } }
    const mysql: Datasource = { ...sqlite, engine: "mysql", config: { ...config, port: 3306 } }
    for (const source of [sqlite, postgres, mysql]) {
        const parent = constraint(source)
        const { sql, parameters } = compileQuery(source, child, tables, "rows", [relation], { parent, pageInfo: true })
        assert.deepEqual(parameters, ["%A'!!!_!%%", 7, "paid"])
        assert.ok(!sql.includes(key))
        assert.match(sql, /EXISTS \(SELECT 1 FROM /)
        assert.match(sql.replaceAll("\x60", '"'), /ORDER BY "id" desc LIMIT 4 OFFSET 3$/i)
        if (source.engine === "postgresql") {
            assert.match(sql, /FROM ONLY "shop""one"\."orders" WHERE EXISTS .*"orders"\."status" = \$3/)
            assert.match(sql, /FROM ONLY "shop""one"\."customers" .*linked_parent\."id" = "orders"\."payer""id" AND linked_parent\."id" = \$2/)
            assert.match(sql, /CAST\("label" AS TEXT\) LIKE \$1 ESCAPE '!'.*"customers"\."id" IS NOT NULL/)
        } else {
            assert.equal(sql.match(/\?/g)?.length, parameters.length)
            if (source.engine === "mysql") assert.match(sql, /^SELECT \/\*\+ MAX_EXECUTION_TIME\(5000\) \*\//)
        }
    }
})

test("only supported, unambiguous single-key table mappings can bind and their fingerprints include the source and key shape", () => {
    const metadata = groupColumns(["BASE TABLE", "VIEW", "FOREIGN", "SYSTEM VIEW"].map((type) => ({
        table_name: type, table_type: type, column_name: "id", data_type: "integer",
    })))
    assert.deepEqual(metadata.tables.map(({ kind }) => kind), ["table", "view", "unknown", "view"])
    const resolve = (metadata: TableInfo[], relations = [relation], sourceId: string = id) =>
        resolveRowsRelation(sourceId, "sqlite", metadata, relations, relationId)
    const initial = resolve(tables)
    assert.ok(initial)
    assert.deepEqual(resolve(tables, [{ ...relation, description: "edited" }]), initial)
    assert.notEqual(resolve(tables, [relation], randomUUID())?.mappingFingerprint, initial.mappingFingerprint)
    const unkeyed = { ...orders, columns: orders.columns.slice(1) }
    assert.notEqual(resolve([unkeyed, customer])?.mappingFingerprint, initial.mappingFingerprint)
    for (const relations of [[], [relation, relation], [{ ...relation, source: undefined }], [{ ...relation, toTable: "orders" }]]) {
        assert.equal(resolve(tables, relations), undefined)
    }
    for (const table of [orders, customer]) {
        const composite = { ...table, columns: [...table.columns, { name: "other", type: "integer", primaryKeyPosition: 2 }] }
        for (const replacement of [composite, { ...table, kind: "view" as const }, { ...table, kind: "unknown" as const }]) {
            assert.equal(resolve(tables.map((item) => item === table ? replacement : item)), undefined)
        }
    }
    for (const change of [{ nullable: true }, { nullable: undefined }, { primaryKeyPosition: 2 }, { primaryKeyPosition: undefined }]) {
        assert.equal(resolve([orders, { ...customer, columns: [{ ...customer.columns[0]!, ...change }] }]), undefined)
    }
    for (const type of ["bigint", "INT8", "decimal", "numeric", "REAL", "blob", "date", "json"]) {
        const changed = tables.map((table) => ({ ...table, columns: table.columns.map((column) => ({ ...column, type })) }))
        assert.equal(resolve(changed), undefined)
    }
    assert.equal(resolveRowsRelation(id, "file", tables, [relation], relationId), undefined)
})

test("invalid keys, parent plans, hidden columns, source swaps and derived queries fail before execution", () => {
    const parent = constraint(sqlite)
    const run = (change: Partial<ParentConstraint>) =>
        compileQuery(sqlite, child, tables, "rows", [relation], { parent: { ...parent, ...change } })
    for (const key of [Number.MAX_SAFE_INTEGER + 1, 1.5, "7", "9223372036854775807", "1' OR TRUE", undefined]) {
        assert.throws(() => run({ key }), { reason: "workspace_invalid_params" })
    }
    for (const key of [3, "", "A\0B", "\ud800", "\ufffd", "a".repeat(WORKSPACE_ROW_KEY_MAX_LENGTH + 1)]) {
        assert.throws(() => normalizeParentKey(key, "text"), { reason: "workspace_invalid_params" })
    }
    for (const change of [
        { datasourceId: randomUUID() }, { fields: ["label"] }, { fields: ["id", "hidden"] },
        { distinct: true }, { table: "orders" }, { sql: "SELECT 1" }, { filters: [{ ...parent.query.filters[0]!, field: "secret" }] },
    ]) assert.throws(() => run({ query: { ...parent.query, ...change } }), { code: "invalid_input" })
    assert.throws(() => run({ mappingFingerprint: "x".repeat(43) }), unavailable)
    assert.throws(() => compileQuery(sqlite, child, tables, "rows", [], { parent }), unavailable)
    assert.throws(() => compileQuery(sqlite, { ...child, sql: child.sql!.replace("SELECT", "SELECT DISTINCT") }, tables, "rows", [relation], { parent }))
    assert.throws(() => compileQuery(sqlite, child, tables, "count", [relation], { parent }))
    assert.throws(() => compileQuery(sqlite, child, tables, "rows", [relation], { parent, rowIdentity: { field: "id", value: 1 } }))
})
