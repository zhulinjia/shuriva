import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { registerSqliteCalendar } from "../../server/datasources/adapters/sqlite-calendar.js"
import { chartCalendar } from "../../server/datasources/chart-window.js"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery } from "../../server/datasources/query.js"
import { chartTimeSchema } from "../../shared/schemas/workspace-blocks/chart.js"
import { chartQueryParamsSchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import { calendarSlots, interval } from "../../src/components/workspace-blocks/chart/calendar.js"

import { nativeQuery, testAccess } from "../fixtures/native-query.js"

const source: Datasource = { id: randomUUID(), engine: "sqlite", name: "订单", config: { path: ":memory:" } }
const detail = nativeQuery(source.id, "SELECT id FROM orders", "orders", ["id"], { id: "detail", identity: "id" })
const query = nativeQuery(source.id, `SELECT DATE(placed) AS period, COUNT(id) AS events FROM orders
    WHERE tenant = 'north' AND state = 'paid' GROUP BY DATE(placed) ORDER BY period`, "orders", ["period", "events"], {
    id: "trend", timeAxis: { field: "placed", as: "period", unit: "day" }, inputs: ["placed"],
    annotations: { dimensions: ["period"], measures: [{ fn: "count", field: "id", as: "events" }] }, limit: 200,
})
const access = testAccess([{ name: "orders", columns: ["id", "placed", "state", "tenant"].map(name => ({ name })) }])
const now = new Date(2026, 3, 10, 12, 45).getTime()
const range = { type: "rolling", unit: "minute", count: 30 } as const
const fixed = { type: "fixed", from: "2026-04-10", to: "2026-04-10" } as const
const row = (period: string, events = 1) => ({ period, events })

function fixture(t: TestContext, type: "DATE" | "DATETIME" = "DATETIME") {
    const db = new Database(":memory:")
    t.after(() => db.close())
    registerSqliteCalendar(db)
    const tables: TableInfo[] = [{ name: query.table, columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 }, { name: "placed", type },
        { name: "state", type: "TEXT" }, { name: "tenant", type: "TEXT" },
    ] }]
    db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY, placed " + type + ", state TEXT, tenant TEXT)")
    const insert = db.prepare("INSERT INTO orders (placed, state, tenant) VALUES (?, ?, ?)")
    function add(time: string | number, state = "paid", tenant = "north") {
        return insert.run(typeof time === "number" ? new Date(time).toISOString() : time, state, tenant).lastInsertRowid
    }
    function run({ sql, parameters }: ReturnType<typeof compileQuery>) {
        assert.doesNotMatch(sql, /north|paid|202[56]-\d\d-\d\d/)
        return db.prepare(sql).all(...parameters)
    }
    function read(chart: ChartQueryParams, evaluatedAt = now, limit = query.limit) {
        return run(compileQuery(source, { ...query, limit }, tables, "rows", [], { chart, access, evaluatedAt }))
    }
    function inspect(chart: ChartQueryParams, value: string) {
        const link = { query, params: { componentId: "trend", chart, value } }
        return run(compileQuery(source, detail, tables, "rows", [], { link, access, evaluatedAt: now + 90_000 }))
    }
    return { add, read, inspect, tables }
}

test("thirty minutes resolve to minute points without changing explicit hourly and daily totals", t => {
    const { add, read } = fixture(t)
    for (let i = -1; i <= 30; i++) add(now - i * 60_000)
    const rows = Array.from({ length: 30 }, (_, i) => row("2026-04-10 12:" + (15 + i) + ":00"))
    assert.deepEqual(read({ range }), rows)
    assert.deepEqual(read({ range, unit: "minute" }), rows)
    assert.deepEqual(read({ range, unit: "hour" }), [row("2026-04-10 12:00:00", 30)])
    assert.deepEqual(read({ range, unit: "day" }), [row(fixed.from, 30)])
})

test("a rolling second interval retains both fractional endpoints and uses its full span for the previous period", t => {
    const { add, read } = fixture(t)
    const anchor = now + 23_456
    const chart = { range: { type: "rolling", unit: "second", count: 17 }, anchor } as const
    for (const offset of [-34_001, -34_000, -17_001, -17_000, -1, 0]) add(anchor + offset)
    const expected = [row("2026-04-10 12:45:06"), row("2026-04-10 12:45:23")]
    assert.deepEqual(read(chart), expected)
    assert.deepEqual(read({ ...chart, compare: "previous" }), expected)
})

test("display budget changes the density of an arbitrary duration while accounting for every event", t => {
    const { add, read } = fixture(t)
    const span = { ...range, count: 233 }
    for (let i = 0; i <= span.count; i++) add(now - i * 60_000)
    const narrow = read({ range: span, targetPoints: 20 })
    const wide = read({ range: span, targetPoints: 60 })
    assert.equal(total(narrow), span.count)
    assert.equal(total(wide), span.count)
    assert.ok(narrow.length < wide.length)
})

function total(rows: unknown[]) {
    let result = 0
    for (const item of rows) {
        assert.ok(item && typeof item === "object" && "events" in item && typeof item.events === "number")
        result += item.events
    }
    return result
}

test("adaptive grouping counts both partial minute buckets against the row limit before executing SQL", t => {
    const { add, read, tables } = fixture(t)
    const limit = 30
    const cutoff = now + 18_123
    add(cutoff - 30 * 60_000)
    for (let i = 0; i < 30; i++) add(now - i * 60_000)
    const manual = read({ range, unit: "minute" }, cutoff)
    assert.equal(manual.length, 31)
    const automatic = read({ range }, cutoff, limit)
    assert.equal(total(automatic), 31)
    const axis = chartCalendar({ range }, new Date(cutoff), { query: { ...query, limit }, tables })
    assert.ok(axis.keys && axis.keys.length <= limit)
    assert.equal(automatic.length, axis.keys.length)
})

function selectZone(t: TestContext, timezone: string) {
    const zone = process.env.TZ
    const initial = Intl.DateTimeFormat().resolvedOptions().timeZone
    process.env.TZ = timezone
    t.after(() => {
        // On Windows deleting TZ alone can leave the previous ICU override active.
        process.env.TZ = zone ?? initial
        if (zone === undefined) delete process.env.TZ
    })
}

test("the automatic minute axis spans both sides of a backwards clock jump without filling the gap", t => {
    selectZone(t, "America/New_York")
    const { read, add, tables } = fixture(t)
    const anchor = Date.parse("2026-11-01T06:15:00Z")
    const chart = { range, anchor }
    add(Date.parse("2026-11-01T05:53:00Z"))
    add(Date.parse("2026-11-01T06:03:00Z"))
    const keys = ["2026-11-01 01:03:00", "2026-11-01 01:53:00"]
    assert.deepEqual(read(chart), keys.map(key => row(key)))
    const axis = chartCalendar(chart, new Date(anchor), { query, tables })
    const visible = calendarSlots(keys, interval(chart, axis), false)
    assert.equal(visible?.length, 30)
    assert.deepEqual(visible?.slice(14, 16), ["2026-11-01 01:14:00", "2026-11-01 01:45:00"])
})

for (const minute of ["15", "59"]) {
    test("clock drill retains both New York 01:" + minute + " folds and no intervening minute", t => {
        selectZone(t, "America/New_York")
        const { add, read, inspect } = fixture(t)
        const anchor = Date.parse("2026-11-01T07:00:00Z")
        const key = "2026-11-01 01:" + minute + ":"
        const parent = { range: { type: "rolling", unit: "hour", count: 2 }, unit: "minute", anchor } as const
        const chart = { ...parent, unit: "second", clip: { unit: "minute", key: key + "00" } } as const
        // Two offset-bearing instants share one local minute. The prior window has no repeated hour.
        const earlier = Date.parse("2026-11-01T05:" + minute + ":02Z")
        const later = Date.parse("2026-11-01T06:" + minute + ":03Z")
        const first = add(earlier)
        const last = add(later)
        add(earlier - 7_200_000)
        add(later - 7_200_000)
        add(Date.parse("2026-11-01T06:07:20Z"))
        add(Date.parse("2026-11-01T04:07:20Z"))
        const expected = [row(key + "02"), row(key + "03")]
        assert.deepEqual(read(parent), [row("2026-11-01 01:07:00"), row(key + "00", 2)])
        assert.deepEqual(inspect(parent, key + "00"), [{ id: first }, { id: last }])
        assert.deepEqual(read(chart), expected)
        assert.deepEqual(inspect(chart, key + "03"), [{ id: last }])
        assert.deepEqual(read({ ...chart, compare: "previous" }), expected)
        assert.equal(chartCalendar(chart, new Date(anchor)).keys?.length, 60)
        const { matches } = chartCalendar({ ...chart, compare: "previous" }, new Date(anchor))
        assert.equal(matches?.length, 60)
        const period = matches?.find(item => item.key === key + "02")?.period
        assert.ok(period?.includes("2026-10-31 23:" + minute + ":02"))
        assert.ok(period?.includes("2026-11-01 00:" + minute + ":02"))
    })
}

test("a half-hour spring jump still has a valid 02:00 bucket with thirty real minutes", t => {
    selectZone(t, "Australia/Lord_Howe")
    const { read, add, inspect } = fixture(t)
    const anchor = Date.parse("2026-10-03T16:10:00Z")
    const parent = { range: { type: "rolling", unit: "hour", count: 2 }, unit: "hour", anchor } as const
    const key = "2026-10-04 02:00:00"
    const drill = { ...parent, unit: "minute", clip: { unit: "hour", key } } as const
    add("2026-10-03T15:29:59.999Z")
    const first = add("2026-10-03T15:30:00Z")
    const last = add("2026-10-03T15:59:59.999Z")
    add("2026-10-03T16:00:00Z")
    assert.deepEqual(read(parent), [row("2026-10-04 01:00:00"), row(key, 2), row("2026-10-04 03:00:00")])
    assert.deepEqual(inspect(parent, key), [{ id: first }, { id: last }])
    assert.deepEqual(read(drill), [row("2026-10-04 02:30:00"), row("2026-10-04 02:59:00")])
    const { keys } = chartCalendar(drill, new Date(anchor))
    assert.equal(keys?.length, 30)
    assert.equal(keys?.[0], "2026-10-04 02:30:00")
    const wall = add("2026-10-04 02:15:00")
    assert.deepEqual(read(parent), [row("2026-10-04 01:00:00"), row(key, 3), row("2026-10-04 03:00:00")])
    assert.deepEqual(inspect(parent, key), [{ id: first }, { id: last }, { id: wall }])
    assert.deepEqual(read(drill), [row("2026-10-04 02:15:00"), row("2026-10-04 02:30:00"), row("2026-10-04 02:59:00")])
    assert.deepEqual(read({ ...drill, clip: { unit: "hour", key: "2026-10-04 01:00:00" } }), [row("2026-10-04 01:59:00")])
})

test("an explicit unzoned record in a skipped hour can be inspected and drilled without importing a zoned instant", t => {
    selectZone(t, "America/New_York")
    const { read, add, inspect } = fixture(t)
    const parent = { range: { type: "fixed", from: "2026-03-08", to: "2026-03-08" }, unit: "hour" } as const
    const key = "2026-03-08 02:00:00"
    const minute = "2026-03-08 02:15:00"
    const drill = { ...parent, unit: "minute", clip: { unit: "hour", key } } as const
    const child = { ...parent, unit: "second", clip: { unit: "minute", key: minute } } as const
    const id = add("2026-03-08 02:15:03")
    add("2026-03-08T07:15:03Z")
    add("2026-03-08T02:15:03Z")
    assert.deepEqual(read(parent), [row(key), row("2026-03-08 03:00:00")])
    assert.deepEqual(inspect(parent, key), [{ id }])
    assert.deepEqual(read(drill), [row(minute)])
    assert.deepEqual(inspect(drill, minute), [{ id }])
    assert.deepEqual(read(child), [row("2026-03-08 02:15:03")])
    add("2026-03-08 01:59:59")
    assert.deepEqual(read({ ...drill, clip: { unit: "hour", key: "2026-03-08 01:00:00" } }), [row("2026-03-08 01:59:00")])
    assert.deepEqual(read({ ...drill, clip: { unit: "hour", key: "2026-03-08 03:00:00" } }), [row("2026-03-08 03:15:00")])
})

test("SQLite uses the same local boundaries for sub-day multiples in zoned and wall times and linked rows", t => {
    const { add, read, inspect } = fixture(t)
    const local = "2026-04-10 13:47:43.999"
    const first = add(local)
    const second = add(new Date(local.replace(" ", "T")).getTime())
    add("2026-04-11")
    const expected = {
        second: "13:47:43", "5s": "13:47:40", "10s": "13:47:40", "15s": "13:47:30", "30s": "13:47:30",
        minute: "13:47:00", "5m": "13:45:00", "15m": "13:45:00", "30m": "13:30:00",
        hour: "13:00:00", "3h": "12:00:00", "6h": "12:00:00", "12h": "12:00:00",
    }
    for (const [unit, label] of Object.entries(expected)) {
        const chart = chartQueryParamsSchema.parse({ range: fixed, unit })
        const key = fixed.from + " " + label
        assert.deepEqual(read(chart), [row(key, 2)], unit)
        assert.deepEqual(inspect(chart, key), [{ id: first }, { id: second }], unit)
    }
})

test("minute to second drill clips both sides of the rolling interval and preserves its comparison offsets", t => {
    const { add, read, inspect } = fixture(t)
    const anchor = now + 18_123
    const start = anchor - 30 * 60_000
    const previous = start - 30 * 60_000
    const year = new Date(2025, 3, 10, 12, 15, 18, 123).getTime()
    const first = { key: "2026-04-10 12:15:00", unit: "minute" } as const
    const last = { key: "2026-04-10 12:45:00", unit: "minute" } as const
    const chart = { range, unit: "second", anchor, clip: first } as const
    for (const instant of [start, previous, year]) {
        add(instant - 1)
        add(instant, "cancelled")
        add(instant, "paid", "south")
        add(instant + 41_876)
        add(instant + 41_877)
    }
    const id = add(start)
    add(previous)
    add(previous)
    add(year)
    add(year)
    add(year)
    add(anchor - 1)
    add(anchor)
    const key = "2026-04-10 12:15:18"
    const end = row("2026-04-10 12:15:59")
    assert.deepEqual(read(chart), [row(key), end])
    assert.deepEqual(read({ ...chart, compare: "previous" }), [row(key, 2), end])
    assert.deepEqual(read({ ...chart, compare: "year" }), [row(key, 3), end])
    assert.deepEqual(read({ ...chart, clip: last }), [row("2026-04-10 12:45:18")])
    assert.deepEqual(inspect(chart, key), [{ id }])
    assert.throws(() => inspect(chart, "2026-04-10 12:16:00"))
})

test("a fixed-date clock drill intersects the selected hours and shifts by the original number of calendar days", t => {
    const { add, read, inspect } = fixture(t)
    const chart = {
        range: { ...fixed, from: "2026-04-09" }, unit: "minute",
        clip: { unit: "3h", key: "2026-04-10 12:00:00" },
    } as const
    for (const date of ["2026-04-08", "2026-04-10"]) {
        add(date + " 11:59:59.999")
        add(date + " 12:00:00")
        add(date + " 14:59:59.999")
        add(date + " 15:00:00")
    }
    add("2026-04-08 12:00:59.999")
    const id = add("2026-04-10 12:01:00")
    const first = "2026-04-10 12:00:00"
    const middle = "2026-04-10 12:01:00"
    const last = "2026-04-10 14:59:00"
    assert.deepEqual(read(chart), [row(first), row(middle), row(last)])
    assert.deepEqual(read({ ...chart, compare: "previous" }), [row(first, 2), row(last)])
    assert.deepEqual(inspect(chart, middle), [{ id }])
    assert.throws(() => inspect(chart, "2026-04-10 15:00:00"))
})

test("DATE stays at day precision in automatic mode, while explicit seconds treat dates as local midnight", t => {
    const { add, read } = fixture(t, "DATE")
    add(fixed.from)
    add("2026-04-11")
    const midnight = new Date(2026, 3, 10).getTime()
    assert.deepEqual(read({ range }, midnight), [])
    assert.deepEqual(read({ range }, midnight + 1), [row(fixed.from)])
    assert.deepEqual(read({ range, unit: "second" }, midnight + 1), [row(fixed.from + " 00:00:00")])
})

test("runtime density and clock clips cannot enter saved settings, bypass filters or supply raw bounds", t => {
    const { read, inspect, tables } = fixture(t)
    const clip = { key: "2026-04-10 12:20:00", unit: "5m" } as const
    const chart = { range, anchor: now, clip, unit: "minute" } as const
    for (const input of [{ range, targetPoints: 30 }, chart, { range, clip }]) {
        assert.equal(chartTimeSchema.safeParse(input).success, false)
    }
    for (const targetPoints of [0, -1, 3.5, 10_000_000, "30"]) {
        assert.equal(chartQueryParamsSchema.safeParse({ range, targetPoints }).success, false)
    }
    for (const key of ["2026-04-10 12:21:00", "2026-04-10 12:50:00", "2026-02-30 12:20:00", "2026-04-10 12:20:00Z"]) {
        assert.throws(() => read({ ...chart, clip: { ...clip, key } }), key)
    }
    assert.throws(() => inspect({ range, unit: "5m", anchor: now }, "2026-04-10 12:21:00"))
    const denied = testAccess([{ name: query.table, columns: ["id", "state", "tenant"].map(name => ({ name })) }])
    for (const input of [{ range }, chart, { ...chart, compare: "previous" } as const]) {
        assert.throws(() => compileQuery(source, query, tables, "rows", [], { chart: input, access: denied }), { code: "forbidden" })
    }
})
