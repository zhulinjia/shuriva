import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery, resolveQueryTable } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import { assertClarification, assertDraft, scriptedTurn } from "../fixtures/assistant-input.js"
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

function counts(datasourceId: string) {
    return querySchema.parse({
        id: "summary", datasourceId, table: name, fields: ["people", "events"],
        aggregates: [
            { fn: "countDistinct", field: "actor", as: "people" },
            { fn: "count", field: "event_id", as: "events" },
        ],
    })
}

async function eventSource(t: TestContext) {
    const { directory, storage } = await createFixture(t)
    const path = join(directory, "events.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE settled_events(event_id INTEGER PRIMARY KEY, actor INTEGER, display TEXT, outcome TEXT);
            INSERT INTO settled_events VALUES
                (1, 42, 'Same', 'settled'), (2, 42, 'Same', 'settled'), (3, 1, 'Z', 'failed'),
                (4, 7, 'Same', 'settled'), (5, 7, 'Same', 'failed'), (6, 7, 'Same', 'settled'),
                (7, NULL, 'Unknown', 'unassigned'), (8, NULL, 'Unknown', 'unassigned');
        `)
    } finally {
        db.close()
    }
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const source = await sources.create({ engine: "sqlite", name: "events", config: { path } })
    return { sources, id: source.id }
}

test("a filtered distinct projection returns each identity once across pages, even with duplicate names", async (t) => {
    const { sources, id } = await eventSource(t)
    const query = plan(id)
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
})

test("countDistinct counts non-null identities once per group and requires AI access to the source field", async (t) => {
    const { sources, id } = await eventSource(t)
    const query = counts(id)
    const task = { datasourceIds: [id], instruction: "统计参与人数和事件数" }
    const propose = () => scriptedTurn(sources, task, "create", () => ({
        version: 2, title: "参与人数", queries: [query],
        components: query.fields.map((field) => ({ type: "metric", id: field, title: field, field, queryId: query.id })),
    }), name)
    const draft = assertDraft(await propose())
    assert.deepEqual(await sources.execute(draft.queries[0]!), [{ people: 3, events: 8 }])
    assert.deepEqual(await sources.execute({ ...query, filters: plan(id).filters }), [{ people: 2, events: 4 }])
    const empty = await sources.execute({ ...query, filters: [{ field: "event_id", operator: "lt", value: 0 }] })
    assert.deepEqual(empty, [{ people: 0, events: 0 }])
    const grouped = { ...query, groupBy: ["outcome"], fields: ["outcome", ...query.fields] }
    assert.deepEqual(await sources.execute(grouped), [
        { outcome: "failed", people: 2, events: 2 },
        { outcome: "settled", people: 2, events: 4 },
        { outcome: "unassigned", people: 0, events: 2 },
    ])
    const unassigned = await sources.execute({ ...grouped, having: [{ field: "people", operator: "lt", value: 1 }] })
    assert.deepEqual(unassigned, [{ outcome: "unassigned", people: 0, events: 2 }])
    const { preferences } = await sources.describe(id)
    await sources.updateMetadata(id, { ...preferences, aiScope: { mode: "selected", tables: [{ name, columns: ["event_id"] }] } })
    assertClarification(await propose())
})

function engines(id: string): Datasource[] {
    const connection = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    return [
        { id, name, engine: "sqlite", config: { path: ":memory:" } },
        { id, name, engine: "file", config: {} },
        { id, name, engine: "postgresql", config: { ...connection, port: 5432, schema: "billing" } },
        { id, name, engine: "mysql", config: { ...connection, port: 3306 } },
    ]
}

test("distinct ordering uses only projected columns in all engines and parameters remain bound", () => {
    const id = randomUUID()
    const literal = "a'b!_%"
    const query = plan(id)
    query.filters[0]!.value = literal
    for (const source of engines(id)) {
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

test("countDistinct compiles a single authorized column with bound HAVING values in every dialect", () => {
    const id = randomUUID()
    const query = querySchema.parse({ ...counts(id), having: [{ field: "people", operator: "gte", value: 2 }] })
    for (const source of engines(id)) {
        const { outputTable } = resolveQueryTable(query, [table], source.engine)
        assert.deepEqual(outputTable.columns[0], { name: "people", type: "integer", nullable: false })
        const { sql, parameters } = compileQuery(source, query, [table])
        const normalized = sql.replaceAll("`", '"')
        assert.match(normalized, /COUNT\(DISTINCT "actor"\) AS "people", COUNT\("event_id"\) AS "events"/)
        assert.ok(normalized.includes(' HAVING COUNT(DISTINCT "actor") >= ' + (source.engine === "postgresql" ? "$1" : "?")))
        assert.deepEqual(parameters, [2])
        assert.throws(() => compileQuery(source, { ...query, distinct: true }, [table]), { reason: "workspace_invalid_params" })
        const restricted = { ...table, columns: table.columns.filter((column) => column.name !== "actor") }
        assert.throws(() => compileQuery(source, query, [restricted]), { reason: "workspace_field_unavailable" })
    }
    const aggregate = query.aggregates![0]!
    for (const invalid of [{ field: ["actor", "display"] }, { distinct: true }, { fn: "COUNT(DISTINCT actor)" }]) {
        assert.equal(querySchema.safeParse({ ...query, aggregates: [{ ...aggregate, ...invalid }] }).success, false)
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
