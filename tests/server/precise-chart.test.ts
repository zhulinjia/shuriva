import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { registerSqliteCalendar } from "../../server/datasources/adapters/sqlite-calendar.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery } from "../../server/datasources/query.js"
import { chartLinkParamsSchema, chartQueryParamsSchema, querySchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"

const source: Datasource = { id: randomUUID(), engine: "sqlite", name: "订单", config: { path: ":memory:" } }
const details = querySchema.parse({ id: "details", datasourceId: source.id, table: "orders", fields: ["id"], operation: { id: "data.query", version: 2 } as const, sql: "SELECT id FROM orders" })
const orders = querySchema.parse({
    ...details, id: "orders", fields: ["period", "events", "people"],
    timeAxis: { field: "placed", as: "period", unit: "day" },
    sql: "SELECT DATE(placed) AS period, COUNT(id) AS events, COUNT(DISTINCT buyer) AS people FROM orders WHERE state = :state AND tenant = :tenant GROUP BY DATE(placed) ORDER BY period",
    parameters: { state: "paid", tenant: "north" },
})
const access = { version: 3 as const, tables: [{ name: "orders", columns: ["id","buyer","placed","state","tenant"].map(readableField) }] }
const anchor = new Date(2026, 0, 1, 0, 45, 0, 123).getTime()
const rolling = { range: { type: "rolling", unit: "minute", count: 90 }, unit: "hour", anchor } as const
const first = "2025-12-31 23:00:00"
const second = "2026-01-01 00:00:00"
const clipDay = (day: string) => ({ from: day, to: day })
const bucket = (period: string, events: number, people = events) => ({ period, events, people })

function fixture(t: TestContext, type: "DATE" | "DATETIME" = "DATETIME") {
    const db = new Database(":memory:")
    t.after(() => db.close())
    registerSqliteCalendar(db)
    const tables: TableInfo[] = [{ name: "orders", columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "placed", type },
        { name: "buyer", type: "INTEGER" }, { name: "state", type: "TEXT" }, { name: "tenant", type: "TEXT" },
    ] }]
    db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY, placed " + type + ", buyer INTEGER, state TEXT, tenant TEXT)")
    const insert = db.prepare("INSERT INTO orders(placed, buyer, state, tenant) VALUES (?, ?, ?, ?)")
    function add(placed: string | number | null, buyer: number, state = "paid", tenant = "north") {
        const stamp = typeof placed === "number" ? new Date(placed).toISOString() : placed
        return insert.run(stamp, buyer, state, tenant).lastInsertRowid
    }
    function run({ sql, parameters }: ReturnType<typeof compileQuery>) {
        assert.doesNotMatch(sql, /north|paid|202[456]-\d\d-\d\d/)
        return db.prepare(sql).all(...parameters)
    }
    // A later read (drill, retry or comparison) must reuse the original millisecond anchor.
    function read(chart: ChartQueryParams, query = orders) {
        const evaluatedAt = (chart.anchor ?? anchor) + 120_000
        return run(compileQuery(source, query, tables, "rows", [], { chart, access, evaluatedAt }))
    }
    function inspect(chart: ChartQueryParams, value: string) {
        const link = { query: orders, params: { componentId: "trend", chart, value } }
        return run(compileQuery(source, details, tables, "rows", [], { link, access, evaluatedAt: anchor + 120_000 }))
    }
    return { add, read, inspect, tables }
}

test("a 90-minute previous interval aligns rows before grouping, DISTINCT, HAVING and paging", t => {
    const { add, read } = fixture(t)
    const start = anchor - 90 * 60_000
    const prior = start - 90 * 60_000
    add(prior - 1, 90)
    add(prior, 1)
    add("2025-12-31 22:00:00.000", 1)
    add("2025-12-31 22:29:59.999", 2)
    // 22:30 maps to exactly 00:00 the next day. The buyer appears in two
    // original SQL hours but counts once in the aligned hour.
    add("2025-12-31 22:30:00.000", 3)
    add("2025-12-31 23:00:00.000", 3)
    add("2025-12-31 23:14:59.999", 3)
    add(start - 1, 4)
    add(start, 5)
    add("2025-12-31 23:59:59.999", 5)
    add(second, 6)
    add(anchor - 1, 7)
    add(anchor, 91)
    for (const time of [start - 1, start]) {
        add(time, 92, "cancelled")
        add(time, 93, "paid", "south")
    }
    const current = [bucket(first, 2, 1), bucket(second, 2)]
    const previous = [bucket(first, 3, 2), bucket(second, 4, 2)]
    const compare = { ...rolling, compare: "previous" } as const
    assert.deepEqual(read(rolling), current)
    assert.deepEqual(read(compare), previous)
    assert.deepEqual(read(compare, querySchema.parse({ ...orders, limit: 1, offset: 1 })), previous.slice(1))
    assert.deepEqual(read(compare, querySchema.parse({ ...orders, sql: orders.sql!.replace(" ORDER BY", " HAVING COUNT(id) > 3 ORDER BY") })), previous.slice(1))
    for (const [i, day] of ["2025-12-31", "2026-01-01"].entries()) {
        const clip = clipDay(day)
        assert.deepEqual(read({ ...rolling, clip }), [current[i]])
        assert.deepEqual(read({ ...compare, clip }), [previous[i]])
    }
    assert.deepEqual(read({ ...compare, unit: "day" }), [bucket("2025-12-31", 3, 2), bucket("2026-01-01", 4, 2)])
})

test("hourly drill and selected details keep both the date intersection and the original exact boundaries", t => {
    const { add, read, inspect } = fixture(t)
    const chart = { ...rolling, range: { type: "rolling", unit: "hour", count: 1 } } as const
    const start = anchor - 3_600_000
    add(start - 1, 1)
    const a = add(start, 2)
    const b = add("2025-12-31 23:59:59.999", 3)
    const c = add("2026-01-01", 4)
    const d = add(anchor - 1, 4)
    add(anchor, 5)
    add(anchor - 1, 6, "cancelled")
    add(anchor - 1, 7, "paid", "south")
    const earlier = { ...chart, clip: clipDay("2025-12-31") }
    const later = { ...chart, clip: clipDay("2026-01-01") }
    assert.deepEqual(read({ ...chart, unit: "day" }), [bucket("2025-12-31", 2), bucket("2026-01-01", 2, 1)])
    assert.deepEqual(read(earlier), [bucket(first, 2)])
    assert.deepEqual(read(later), [bucket(second, 2, 1)])
    assert.deepEqual(inspect(earlier, first), [{ id: a }, { id: b }])
    assert.deepEqual(inspect(later, second), [{ id: c }, { id: d }])
    assert.throws(() => inspect(later, first))
    assert.throws(() => inspect({ ...later, compare: "year" }, second))
})

test("year comparison maps both sides of midnight and keeps millisecond cutoffs", t => {
    const { add, read } = fixture(t)
    const end = new Date(2025, 0, 1, 0, 45, 0, 123).getTime()
    const start = end - 90 * 60_000
    add(start - 1, 1)
    add(start, 2)
    add("2025-01-01 00:00:00", 3)
    add(end - 1, 4)
    add(end, 5)
    const chart = { ...rolling, compare: "year" } as const
    assert.deepEqual(read(chart), [bucket(first, 1), bucket(second, 2)])
    assert.deepEqual(read({ ...chart, clip: clipDay("2026-01-01") }), [bucket(second, 2)])
})

test("month-to-date comparison uses the same local cutoff in the prior month and prior year", t => {
    const { add, read } = fixture(t)
    const current = { unit: "day", anchor: new Date(2025, 3, 14, 10, 15, 16, 789).getTime(),
        range: { type: "calendar", unit: "month", toDate: true } } as const
    for (const [i, month] of ["2025-04", "2025-03", "2024-04"].entries()) {
        add(month + "-01 00:00:00.000", 1)
        add(month + "-14 10:15:16.788", 2)
        add(month + "-14 10:15:16.789", 3)
        for (let j = 0; j < i; j++) add(month + "-14 10:00:00", 2)
    }
    for (const [i, compare] of [undefined, "previous", "year"].entries()) {
        const chart = chartQueryParamsSchema.parse({ ...current, compare })
        assert.deepEqual(read(chart), [bucket("2025-04-01", 1), bucket("2025-04-14", i + 1, 1)])
        assert.deepEqual(read({ ...chart, unit: "hour", clip: clipDay("2025-04-14") }), [bucket("2025-04-14 10:00:00", i + 1, 1)])
    }
})

test("a pure DATE is local midnight even if the precise anchor shifts by only one millisecond", t => {
    const { add, read } = fixture(t, "DATE")
    add("2025-12-30", 1)
    add("2025-12-31", 2)
    add("2025-12-31", 2)
    add("2026-01-01", 3)
    add(null, 4)
    const midnight = new Date(2026, 0, 1).getTime()
    const day = { unit: "hour", range: { type: "rolling", unit: "hour", count: 24 }, anchor: midnight } as const
    const after = { ...day, anchor: midnight + 1 }
    assert.deepEqual(read(day), [bucket("2025-12-31 00:00:00", 2, 1)])
    assert.deepEqual(read({ ...day, compare: "previous" }), [bucket("2025-12-31 00:00:00", 1)])
    assert.deepEqual(read(after), [bucket(second, 1)])
    assert.deepEqual(read({ ...after, compare: "previous" }), [bucket(second, 2, 1)])
})

test("comparison and drilling cannot bypass field access, source binding or the chart request contract", t => {
    const { tables } = fixture(t)
    const clip = clipDay("2026-01-01")
    const compare = { ...rolling, clip, compare: "previous" } as const
    for (const chart of [rolling, { ...rolling, clip }, compare]) {
        for (const column of ["placed", "buyer"]) {
            const restricted = { version: 3 as const, tables: [{ name: "orders", columns: access.tables[0]!.columns.filter(c => c.name !== column) }] }
            assert.throws(() => compileQuery(source, orders, tables, "rows", [], { chart, access: restricted }), { code: "forbidden" })
        }
        assert.throws(() => compileQuery(source, { ...orders, datasourceId: randomUUID() }, tables, "rows", [], { chart }))
        assert.throws(() => compileQuery(source, details, tables, "rows", [], { chart }))
    }
    assert.equal(chartLinkParamsSchema.safeParse({ componentId: "trend", value: second, chart: compare }).success, false)
    for (const chart of [
        { ...rolling, clip, anchor: undefined }, { ...rolling, compare: "year", anchor: undefined },
        { ...rolling, anchor: "2026-01-01" }, { ...rolling, anchor: anchor + 0.5 }, { ...rolling, anchor: Number.MAX_SAFE_INTEGER },
        { ...rolling, compare: "other" }, { ...rolling, clip: { ...clip, from: "2026-02-29" } },
        { ...rolling, clip: { ...clip, from: "2026-01-02" } }, { ...rolling, clip: { ...clip, from: "2026-01-01T00:00:00" } },
        { ...compare, range: { type: "calendar", unit: "day" } }, { ...compare, field: "buyer" },
    ]) {
        assert.equal(chartQueryParamsSchema.safeParse(chart).success, false, JSON.stringify(chart))
        assert.throws(() => compileQuery(source, orders, tables, "rows", [], { chart: chart as ChartQueryParams }))
    }
})
