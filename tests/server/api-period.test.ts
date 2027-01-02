import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { parse } from "csv-parse/sync"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { TIME_ZONE_HEADER } from "../../shared/schemas/time-range.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const start = "2026-05-01"
const end = "2026-05-02"
const today = { field: "placed", range: { type: "calendar", unit: "day" } }
const fixed = { field: "placed", range: { type: "fixed", from: start, to: start } }
const fields = [
    { key: "name", path: ["name"], type: "string" },
    { key: "placed", path: ["placed"], type: "string", format: "datetime", nullable: true },
    { key: "day", path: ["day"], type: "string", format: "date" },
    { key: "amount", path: ["amount"], type: "integer" },
] as const
const records = [null, start + " 00:00:00", start + "T18:00:00", end + " 00:00:00", start + " 23:59:59", end + "T12:00:00"]
    .map((placed, index) => ({ name: "n" + index, placed, amount: index + 1, day: placed?.slice(0, 10) ?? end }))

async function fixture(t: TestContext, graph = false, rows = records) {
    const selections: string[] = []
    const { app, source, calls, headers, save } = await apiFixture(t, (url, body) => {
        if (graph) {
            selections.push(JSON.parse(body).query)
            return { data: { items: rows } }
        }
        const pos = (Number(new URL(url, "http://localhost").searchParams.get("page")) - 1) * 2
        return { items: rows.slice(pos, pos + 2), total: rows.length }
    })
    const op = operation({ fields: fields.map(f => ({ ...f, path: [...f.path] })), ...(graph ?
        { root: "items", method: "POST", path: "", result: [] } :
        { inputs: [{ key: "page", type: "integer" }, { key: "size", type: "integer", choices: ["2"] },
            { key: "by", type: "string" }, { key: "direction", type: "string" }],
            order: { field: "by", direction: "direction", allowed: ["placed"] },
            page: { kind: "page", position: "page", size: "size", total: ["total"] } }) })
    const saved = await save({ ...source, operations: [op], ...(graph ? { engine: "graphql",
        schema: "type Item { name: String placed: String day: String amount: Int } type Query { items: [Item] }" } : {}) })
    const query = { operation: queryOperation, id: "q", datasourceId: saved.id, table: op.id,
        api: { revision: saved.revisions[op.id] }, fields: ["name"], sql: "SELECT name FROM directory" }
    const post = (path: string, payload: object) => app.inject({ url: "/api/workspaces" + path, method: "POST", payload, headers })
    async function workspace(queries: object[], components: object[]) {
        const doc = { title: "订单", version: 3, queries, components }
        const created = await post("", doc)
        assert.equal(created.statusCode, 201, created.body)
        const { id, revision } = created.json()
        const scope = { kind: "saved", id, revision }
        const read = async (componentId: string, runtime = {}, extra = {}) => {
            const response = await post("/api/read", { scope, componentId, runtime, params: { inputs: {} }, automatic: false, ...extra })
            assert.equal(response.statusCode, 200, response.body)
            assert.equal(response.headers[TIME_ZONE_HEADER], Intl.DateTimeFormat().resolvedOptions().timeZone)
            assert.ok(response.headers.date)
            return response.json()
        }
        return { scope, read }
    }
    return { selections, calls, post, query, workspace }
}

test("an API period collects a hidden field and pages matches without trusting the upstream total", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 4, 1, 23, 59, 55) })
    const { query, workspace, post, calls } = await fixture(t)
    const { read, scope } = await workspace([{ ...query, limit: 1 }], [
        { id: "orders", type: "table", title: "今日订单", queryId: "q", period: today },
        { id: "count", type: "count", title: "今日笔数", queryId: "q", period: today },
    ])
    assert.equal(calls.length, 0)
    const first = await read("orders")
    assert.deepEqual(first.rows, [{ name: "n1" }])
    assert.equal(first.total, undefined)
    assert.equal(first.more, true)
    assert.equal(calls.length, 2)
    t.mock.timers.tick(10_000)
    const last = await read("orders", { offset: 2 })
    assert.equal(last.snapshotId, first.snapshotId)
    assert.deepEqual(last.rows, [{ name: "n4" }])
    assert.equal(last.total, 3)
    assert.equal((await read("orders")).total, 3)
    assert.deepEqual((await read("count")).rows, [{ count: 3 }])
    const details = await post("/query-details", { ...scope, componentId: "orders", mode: "page" })
    assert.equal(details.statusCode, 200, details.body)
    assert.match(details.json().sql, /placed/)
    assert.doesNotMatch(details.body, /2026-05|__pos/)
    const binding = { revision: scope.revision, componentId: "orders", api: { snapshotId: first.snapshotId, inputs: {} } }
    const path = "/" + scope.id + "/export"
    const options = await post(path + "-options", binding)
    assert.deepEqual(options.json().fields, ["name"])
    const result = await post(path, { ...binding, token: options.json().token, fields: ["name"], scope: "all", format: "csv" })
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(parse(result.body, { bom: true }), [["name"], ["n1"], ["n2"], ["n4"]])
    assert.equal(calls.length, 3)
    const fresh = await read("orders", {}, { refresh: true })
    assert.notEqual(fresh.snapshotId, first.snapshotId)
    assert.deepEqual(fresh.rows, [{ name: "n3" }])
    assert.equal(fresh.total, 2)
})

test("GraphQL metric and chart details inherit the same pre-aggregation period without a second request", async t => {
    const { query, workspace, calls, selections } = await fixture(t, true)
    const detail = { type: "table", title: "明细" }
    const summary = { ...query, fields: ["total"], sql: "SELECT SUM(amount) AS total FROM directory" }
    const { read } = await workspace([summary, { ...query, id: "rows" }, { ...query, id: "byDay", fields: ["day", "total"],
        sql: "SELECT day, SUM(amount) AS total FROM directory GROUP BY day",
        annotations: { dimensions: ["day"], measures: [{ field: "amount", fn: "sum", as: "total" }] } },
    { ...query, id: "points" }], [
        { id: "metric", queryId: "q", title: "金额", type: "metric", field: "total", period: fixed },
        { ...detail, id: "items", queryId: "rows", subview: { ownerId: "metric", event: "inspect", mode: "drawer", title: "订单" } },
        { id: "chart", queryId: "byDay", title: "分组", type: "chart", chartType: "bar", xField: "day", yField: "total", period: fixed },
        { ...detail, id: "list", queryId: "points", subview: { ownerId: "chart", event: "point", mode: "drawer", title: "分组订单" } },
    ])
    assert.equal(calls.length, 0)
    const metric = await read("metric")
    assert.deepEqual(metric.rows, [{ total: 10 }])
    assert.match(selections[0]!, /placed/)
    assert.doesNotMatch(selections[0]!, /\bday\b/)
    const expected = [{ name: "n1" }, { name: "n2" }, { name: "n4" }]
    assert.deepEqual((await read("items", {}, { snapshotId: metric.snapshotId })).rows, expected)
    assert.equal(calls.length, 1)
    const chart = await read("chart")
    assert.deepEqual(chart.rows, [{ day: start, total: 10 }])
    assert.deepEqual((await read("list", { link: { componentId: "chart", value: start } }, { snapshotId: chart.snapshotId })).rows, expected)
    assert.equal(calls.length, 2)
})

test("API date metadata drives table and page filters while returning original values", async t => {
    const { query, workspace, calls } = await fixture(t)
    const { read } = await workspace([{ ...query, fields: ["name", "placed", "day"], sql: "SELECT name, placed, day FROM directory" }], [
        { id: "list", type: "table", queryId: "q", title: "列表",
            pageFilters: [{ id: "dates", field: "placed", operator: "range", valueType: "date", label: "下单日" }] },
    ])
    const result = await read("list", { controls: { dates: { from: start, to: start } } })
    assert.deepEqual(result.filterOptions, [{ field: "placed", date: true }, { field: "day", date: true }])
    assert.equal(result.total, 3)
    assert.deepEqual(result.rows.map((row: { placed: string }) => row.placed), [records[1]!.placed, records[2]!.placed, records[4]!.placed])
    const rule = { field: "day", operator: "eq", values: [start] }
    const table = await read("list", { table: { where: { join: "and", groups: [{ join: "and", rules: [rule] }] } } })
    assert.deepEqual(table.rows, result.rows)
    assert.equal(calls.length, 3)
})

const axis = {
    fields: ["bucket", "total"], timeAxis: { field: "placed", as: "bucket" },
    sql: "SELECT DATE(placed) AS bucket, SUM(amount) AS total FROM directory GROUP BY bucket ORDER BY bucket",
    annotations: { dimensions: ["bucket"], measures: [{ field: "amount", fn: "sum", as: "total" }] },
}
const trend = { id: "trend", type: "chart", title: "趋势", queryId: "q", chartType: "line", xField: "bucket", yField: "total" }

test("API time axis regroups a complete snapshot and keeps its original calendar and point across midnight", async t => {
    const anchor = new Date(2026, 4, 1, 23, 59, 55).getTime()
    t.mock.timers.enable({ apis: ["Date"], now: anchor })
    const { query, workspace, post, calls } = await fixture(t)
    const { read, scope } = await workspace([{ ...query, ...axis }, { ...query, id: "items" }], [
        { ...trend, time: { range: today.range, fill: "gap" }, analysis: { cumulative: true } },
        { type: "table", id: "list", queryId: "items", title: "明细",
            subview: { ownerId: "trend", event: "point", mode: "drawer", title: "明细" } },
    ])
    assert.equal(calls.length, 0)
    const first = await read("trend", { chart: { range: today.range, targetPoints: 24 } })
    assert.equal(first.calendar.anchor, anchor)
    assert.equal(first.calendar.unit, "hour")
    assert.equal(first.calendar.from, start)
    assert.equal(first.rows.length, 3)
    assert.equal(calls.length, 3)
    const snapshot = { snapshotId: first.snapshotId }
    t.mock.timers.tick(10_000)
    const day = await read("trend", { chart: { range: today.range, unit: "day" } }, snapshot)
    assert.deepEqual(day.rows, [{ bucket: start, total: 10 }])
    assert.equal(day.calendar.today, start)
    const dayLink = { componentId: "trend", chart: { range: today.range, unit: "day" }, value: start }
    assert.deepEqual((await read("list", { link: dayLink }, snapshot)).rows, [{ name: "n1" }, { name: "n2" }, { name: "n4" }])
    const chart = { range: today.range, unit: "hour", anchor }
    const value = start + " 18:00:00"
    const hour = await read("trend", { chart }, snapshot)
    assert.deepEqual(hour.rows[1], { bucket: value, total: 3 })
    const clipped = await read("trend", { chart: { ...chart, unit: "minute", clip: { key: value, unit: "hour" } } }, snapshot)
    assert.deepEqual(clipped.rows, [hour.rows[1]])
    assert.equal(clipped.calendar.keys.length, 60)
    const link = { componentId: "trend", chart, value }
    assert.deepEqual((await read("list", { link }, snapshot)).rows, [{ name: "n2" }])
    const binding = { revision: scope.revision, componentId: "list", params: { link }, api: { ...snapshot, inputs: {} } }
    const path = "/" + scope.id + "/export"
    const options = await post(path + "-options", binding)
    assert.equal(options.statusCode, 200, options.body)
    const result = await post(path, { ...binding, token: options.json().token, fields: ["name"], scope: "all", format: "csv" })
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(parse(result.body, { bom: true }), [["name"], ["n2"]])
    assert.equal(calls.length, 3)
    const fresh = await read("trend", { chart: { range: today.range, unit: "day" } }, { refresh: true })
    assert.equal(fresh.calendar.today, end)
    assert.deepEqual(fresh.rows, [{ bucket: end, total: 10 }])
    const stale = await post("/api/read", { scope, componentId: "trend", runtime: { chart }, params: { inputs: {} }, automatic: false, ...snapshot })
    assert.notEqual(stale.statusCode, 200)
    assert.equal(calls.length, 6)
})

test("GraphQL time axes validate the actual date column and group locally without a time range", async t => {
    const { query, workspace, post, selections, calls } = await fixture(t, true)
    const base = { ...query, ...axis, sql: axis.sql.replace("DATE(placed)", "DATE(day)"), timeAxis: { ...axis.timeAxis, field: "day" } }
    for (const [bad, component] of [
        [{ ...base, sql: axis.sql.replace("DATE(placed)", "DATE(name)"), timeAxis: { ...axis.timeAxis, field: "name" } }, trend],
        [{ ...base, timeAxis: axis.timeAxis }, trend],
        [base, { ...trend, time: { unit: "day" }, analysis: { comparison: "previous" } }],
    ]) {
        const denied = await post("", { title: "无效趋势", version: 3, queries: [bad], components: [component] })
        assert.equal(denied.statusCode, 400, denied.body)
    }
    const { read } = await workspace([base], [{ ...trend, time: { unit: "month" }, analysis: { movingAverage: 2 } }])
    assert.equal(calls.length, 0)
    const month = await read("trend")
    assert.deepEqual(month.rows, [{ bucket: start, total: 21 }])
    const days = await read("trend", { chart: { range: { ...fixed.range, to: end }, targetPoints: 50 } }, { snapshotId: month.snapshotId })
    assert.equal(days.calendar.unit, "day")
    assert.deepEqual(days.rows, [{ bucket: start, total: 10 }, { bucket: end, total: 11 }])
    assert.equal(calls.length, 1)
    assert.match(selections[0]!, /day/)
    assert.doesNotMatch(selections[0]!, /\b(?:placed|name)\b/)
})

for (const mode of ["previous", "year"] as const) {
    test("API " + mode + " compares fixed dates and automatic buckets on the same complete snapshot", async t => {
        const priorDate = mode === "previous" ? start : "2025-05-02"
        const rows = [priorDate, end, end].map((day, index) => ({
            ...records[index]!, day, placed: day + " 08:10:00",
        }))
        const { query, workspace, post, calls } = await fixture(t, mode === "year", rows)
        const range = { type: "fixed", from: end, to: end }
        const { read, scope } = await workspace([{ ...query, ...axis }], [
            { ...trend, time: { range }, analysis: { comparison: mode } },
        ])
        const request = (chart: object, extra = {}) => post("/api/read", {
            scope, componentId: "trend", runtime: { chart }, params: { inputs: {} }, automatic: false, ...extra,
        })
        const compare = { range, unit: "hour", anchor: Date.now(), compare: mode }
        assert.equal((await request(compare)).statusCode, 400)
        assert.equal(calls.length, 0)
        const main = await read("trend", { chart: { range, targetPoints: 24 } })
        assert.deepEqual(main.rows, [{ bucket: end + " 08:00:00", total: 5 }])
        const count = calls.length
        const snapshot = { snapshotId: main.snapshotId }
        const chart = { ...compare, anchor: main.calendar.anchor, unit: main.calendar.unit }
        assert.equal((await request({ ...chart, compare: mode === "year" ? "previous" : "year" }, snapshot)).statusCode, 400)
        for (const options of [{ automatic: true }, { refresh: true }, { scope: { ...scope, kind: "version", targetRevision: scope.revision } }]) {
            assert.equal((await request(chart, { ...snapshot, ...options })).statusCode, 400)
        }
        const aligned = await read("trend", { chart }, snapshot)
        assert.equal(aligned.snapshotId, main.snapshotId)
        assert.equal(aligned.calendar.anchor, main.calendar.anchor)
        assert.deepEqual(aligned.rows, [{ bucket: end + " 08:00:00", total: 1 }])
        assert.ok(aligned.calendar.matches.some((m: { key: string }) => m.key === aligned.rows[0].bucket))
        const other = { range: { type: "fixed", from: priorDate, to: priorDate }, unit: "day" }
        const daily = await read("trend", { chart: other }, snapshot)
        assert.deepEqual(daily.rows, [{ bucket: priorDate, total: 1 }])
        const details = await post("/query-details", { ...scope, componentId: "trend", params: { chart }, mode: "page" })
        assert.equal(details.statusCode, 200, details.body)
        assert.match(details.json().sql, /CASE WHEN/)
        assert.doesNotMatch(details.body, /__pos|2026-05|2025-05/)
        assert.equal(calls.length, count)
        await read("trend", { chart: { range, targetPoints: 24 } }, { refresh: true })
        assert.equal((await request(chart, snapshot)).statusCode, 400)
        assert.equal(calls.length, count * 2)
    })
}

test("an API rolling comparison aligns original timestamps before counting distinct customers", async t => {
    const anchor = new Date(2026, 4, 2, 0, 45).getTime()
    t.mock.timers.enable({ apis: ["Date"], now: anchor })
    const rows = ["22:45", "23:10", "23:15", "23:45"].map(time => ({
        ...records[1]!, placed: start + " " + time + ":00",
    }))
    const { query, workspace, calls } = await fixture(t, false, rows)
    const time = { range: { type: "rolling", unit: "minute", count: 90 }, unit: "hour" }
    const { read } = await workspace([{ ...query, ...axis, sql: axis.sql.replace("SUM(amount)", "COUNT(DISTINCT name)"),
        annotations: { dimensions: ["bucket"], measures: [{ field: "name", fn: "countDistinct", as: "total" }] } }],
    [{ ...trend, time, analysis: { comparison: "previous" } }])
    const main = await read("trend")
    assert.deepEqual(main.rows, [{ bucket: start + " 23:00:00", total: 1 }])
    t.mock.timers.tick(30_000)
    const prior = await read("trend", { chart: { ...time, anchor: main.calendar.anchor, compare: "previous" } }, { snapshotId: main.snapshotId })
    assert.deepEqual(prior.rows, [{ bucket: end + " 00:00:00", total: 1 }])
    assert.equal(prior.calendar.anchor, anchor)
    assert.equal(calls.length, 2)
})

test("API history restores the hidden fixed range before grouping and returns only the effective grain", async t => {
    const { query, workspace, post, calls } = await fixture(t)
    const { scope } = await workspace([{ ...query, ...axis }], [{ ...trend, time: { range: fixed.range, unit: "hour" },
        analysis: { comparison: "year" } }])
    const request = { scope: { ...scope, kind: "version", targetRevision: scope.revision },
        componentId: "trend", params: { inputs: {} }, automatic: false }
    const compare = await post("/api/read", { ...request, runtime: { chart: { unit: "day", range: fixed.range, compare: "year" } } })
    assert.equal(compare.statusCode, 400)
    assert.equal(calls.length, 0)
    const response = await post("/api/read", { ...request, runtime: { chart: { unit: "day" } } })
    assert.equal(response.statusCode, 200, response.body)
    const result = response.json()
    assert.equal(result.grain, "hour")
    assert.ok(!("calendar" in result))
    assert.deepEqual(result.rows.map((row: { total: number }) => row.total), [2, 3, 5])
})

test("mixed UTC offsets order by instant for component sorts and before a SQL limit", async t => {
    const dates = ["2026-05-01T19:00:00Z", "2026-05-02T01:00:00.000900+08:00",
        "2026-05-01T11:00:00-07:00", "2026-05-01T17:00:00.000100Z"]
    const rows = dates.map((placed, i) => ({ ...records[i]!, placed }))
    const { query, workspace, calls } = await fixture(t, false, rows)
    const all = { ...query, fields: ["stamp"], sql: "SELECT placed AS stamp FROM directory" }
    const top = { ...all, id: "top", sql: all.sql + " ORDER BY stamp ASC LIMIT 1" }
    const { read } = await workspace([all, top], [
        { id: "list", type: "table", queryId: "q", title: "记录" },
        { id: "first", type: "detail", queryId: "top", title: "最早记录" },
    ])
    const result = await read("list", { orderBy: { field: "stamp", direction: "asc" } })
    assert.deepEqual(result.rows, [3, 1, 2, 0].map(i => ({ stamp: dates[i] })))
    assert.deepEqual((await read("first")).rows, [{ stamp: dates[3] }])
    assert.ok(calls.every(url => !new URL(url, "http://localhost").searchParams.has("by")))
})
