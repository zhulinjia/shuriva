import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { queryEvidence } from "../../src/components/workspace-blocks/shared/query-evidence.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import type { QueryDetails, WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"

const datasourceId = randomUUID()
const query = querySchema.parse({
    id: "q",
    datasourceId,
    table: "events",
    fields: ["stage", "actions", "people", "amount"],
    filters: [],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT stage, COUNT(actor) AS actions, COUNT(DISTINCT actor) AS people, SUM(fee) AS amount FROM events WHERE stage = :p0 GROUP BY stage",
    parameters: {"p0":"private-value"},
    annotations: { measures: [
        { field: "actor", fn: "count", as: "actions" },
        { field: "actor", fn: "countDistinct", as: "people" },
        { field: "fee", fn: "sum", as: "amount" },
    ], dimensions: ["stage"] },
})
const detail: QueryDetails = { datasourceId, engine: "sqlite", table: "events", mode: "rows", sql: "SELECT ...", parameters: [], features: ["group"] }

test("reference SQL distinguishes duplicate keys, NULL, zero, grouping and a missing group", () => {
    const db = new Database(":memory:")
    try {
        db.exec(`CREATE TABLE events (actor INTEGER, stage TEXT, fee INTEGER);
            INSERT INTO events VALUES (7,'private-value',NULL),(7,'private-value',NULL),(NULL,'private-value',NULL),(8,'other',90)`)
        const statement = compileQuery({ id: datasourceId, name: "ref", engine: "sqlite", config: { path: ":memory:" } }, query, [{
            name: "events", columns: [{ name: "actor", type: "integer" }, { name: "stage", type: "text" }, { name: "fee", type: "integer" }],
        }])
        const actual = db.prepare(statement.sql).all(...statement.parameters) as WorkspaceQueryRow[]
        const reference = db.prepare(`SELECT stage, COUNT(actor) actions, COUNT(DISTINCT actor) people, SUM(fee) amount
            FROM events WHERE stage = 'private-value' GROUP BY stage`).all()
        assert.deepEqual(actual, reference)
        assert.deepEqual(actual, [{ stage: "private-value", actions: 2, people: 1, amount: null }])
        const notes = queryEvidence(detail, query, actual, false).join(" ")
        assert.match(notes, /非空计数/)
        assert.match(notes, /非空去重计数/)
        assert.match(notes, /1 个空值/)
        assert.doesNotMatch(notes, /private-value/)
        assert.match(queryEvidence(detail, query, [], false)[0]!, /未返回记录/)
        assert.match(queryEvidence(detail, query, [{ people: "0", amount: "0.000" }], true).join(" "), /还有数据.*结果为零/)
    } finally { db.close() }
})

test("no summary for protected, mismatched or secondary reads and no inference from SQL text", () => {
    for (const item of [{ sql: null }, { datasourceId: randomUUID() }, { table: "other" }, { mode: "tableTotal" as const }]) {
        assert.deepEqual(queryEvidence({ ...detail, ...item }, query, [], false), [])
    }
    const notes = queryEvidence(detail, { ...query, sql: "private-query", annotations: undefined }, [], false).join("")
    assert.doesNotMatch(notes, /private|非空计数/)
    assert.match(queryEvidence({ ...detail, mode: "count" }, query, [{ count: "0" }], false).join(""), /为零/)
})

test("counts distinguish grouped outputs and text extrema never become a numeric zero", () => {
    const count = { ...detail, mode: "count" as const }
    assert.match(queryEvidence(count, query, [{ count: 1 }], false)[0]!, /组数/)
    const scalar = { ...query, fields: ["code"], sql: "SELECT MIN(stage) AS code FROM events", parameters: undefined,
        annotations: { measures: [{ field: "stage", fn: "min" as const, as: "code" }] } }
    assert.match(queryEvidence(count, scalar, [{ count: 1 }], false)[0]!, /聚合后的输出行数/)
    assert.match(queryEvidence(count, scalar, [{ count: 0 }], false).join(""), /计数结果为零/)
    for (const state of ["ready", "paused", "failed", "pending"]) {
        const bindings = new Map([["count", state]])
        const hidden = queryEvidence(count, scalar, [{ count: 0 }], false, bindings)
        assert.deepEqual(hidden, queryEvidence(count, scalar, [{ count: 9 }], false, bindings))
        assert.doesNotMatch(hidden.join(""), /为零/)
        assert.match(hidden.join(""), /聚合后的输出行数/)
    }
    const protectedNotes = queryEvidence(detail, scalar, [{ code: 0 }], false, new Map([["code", "paused"]]))
    assert.doesNotMatch(protectedNotes.join(""), /为零/)
    assert.doesNotMatch(queryEvidence(detail, scalar, [{ code: "000" }], false).join(""), /为零/)
})
