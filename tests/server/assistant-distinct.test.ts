import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import { createFixture } from "./fixture.js"

const name = "settled_events"
const table: TableInfo = {
    name, rowidAlias: "rowid",
    columns: [
        { name: "event_id", type: "integer", primaryKeyPosition: 1 },
        { name: "actor", type: "integer" },
        { name: "display", type: "text" },
        { name: "outcome", type: "text" },
    ],
}

function plan(datasourceId: string) {
    return querySchema.parse({
        id: "q", datasourceId, table: name, fields: ["actor", "display"], distinct: true,
        filters: [{ field: "outcome", operator: "eq", value: "settled" }],
        orderBy: { field: "display", direction: "desc" }, limit: 1,
    })
}

test("a filtered distinct projection returns each identity once across pages, even with duplicate names", async (t) => {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "events.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE settled_events(event_id INTEGER PRIMARY KEY, actor INTEGER, display TEXT, outcome TEXT);
            INSERT INTO settled_events VALUES
                (1, 42, 'Same', 'settled'), (2, 42, 'Same', 'settled'), (3, 1, 'Z', 'failed'),
                (4, 7, 'Same', 'settled'), (5, 7, 'Same', 'failed'), (6, 7, 'Same', 'settled');
        `)
    } finally {
        db.close()
    }
    const { sources } = createApplication(storage)
    try {
        const source = await sources.create({ engine: "sqlite", name: "events", config: { path } })
        const query = plan(source.id)
        const options = { signal: new AbortController().signal, pageInfo: true }
        const people = [{ actor: 7, display: "Same" }, { actor: 42, display: "Same" }]
        assert.deepEqual(await sources.execute(query), people.slice(0, 1))
        assert.deepEqual(await sources.execute(query, "rows", options), people)
        assert.deepEqual(await sources.execute({ ...query, offset: 1 }, "rows", options), people.slice(1))
        assert.deepEqual(await sources.execute({ ...query, offset: 2 }, "rows", options), [])
        assert.deepEqual(await sources.execute(query, "count"), [{ count: 2 }])
        const plain = { ...query, distinct: false, limit: 10 }
        assert.deepEqual(await sources.execute(plain), [people[1], people[1], people[0], people[0]])
        assert.deepEqual(await sources.execute(plain, "count"), [{ count: 4 }])
    } finally {
        await sources.close()
    }
})

test("distinct ordering uses only projected columns in all engines and parameters remain bound", () => {
    const id = randomUUID()
    const connection = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const cases: Datasource[] = [
        { id, name, engine: "sqlite", config: { path: ":memory:" } },
        { id, name, engine: "file", config: {} },
        { id, name, engine: "postgresql", config: { ...connection, port: 5432, schema: "billing" } },
        { id, name, engine: "mysql", config: { ...connection, port: 3306 } },
    ]
    const literal = "a'b!_%"
    const query = plan(id)
    query.filters[0]!.value = literal
    for (const source of cases) {
        const { sql, parameters } = compileQuery(source, query, [table], "rows", [], { pageInfo: true })
        assert.deepEqual(parameters, [literal])
        assert.ok(!sql.includes(literal))
        assert.doesNotMatch(sql, /rowid|event_id/)
        const normalized = sql.replaceAll("`", '"')
        assert.match(normalized, / DISTINCT "actor", "display" FROM /)
        assert.match(normalized, / ORDER BY "display" DESC, "actor" LIMIT 2 OFFSET 0$/)
        if (source.engine === "mysql") assert.ok(sql.startsWith("SELECT /*+ MAX_EXECUTION_TIME(5000) */ DISTINCT "))
        if (source.engine === "postgresql") assert.ok(sql.includes('FROM "billing"."settled_events" WHERE "outcome" = $1'))
    }
})

test("distinct rejects nonprojected sorting, hidden row identities, unconfirmed lookups and invalid identifiers", () => {
    const id = randomUUID()
    const source: Datasource = { id, engine: "file", name, config: {} }
    const query = plan(id)
    const invalid = { reason: "workspace_invalid_params" }
    assert.throws(() => compileQuery(source, { ...query, orderBy: { field: "event_id", direction: "asc" } }, [table]), invalid)
    assert.throws(() => compileQuery(source, query, [table], "rows", [], { rowIdentity: { field: "event_id", value: 1 } }), invalid)
    const lookup = { relationId: randomUUID(), fields: [{ field: "name", as: "display" }] }
    assert.throws(() => compileQuery(source, { ...query, lookup }, [table]), { reason: "file_relation_unavailable" })
    for (const fields of [["actor", "display", "missing"], ["actor", "display", "actor"]]) {
        assert.throws(() => compileQuery(source, { ...query, fields }, [table]), { reason: "workspace_field_unavailable" })
    }
})
