import { scriptProposals } from "../fixtures/script-proposals.js"
import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import type { Datasource, TableInfo } from "../../server/datasources/contracts.js"
import { compileQuery } from "../../server/datasources/query.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER } from "../../shared/schemas/transform-access.js"
import { queryOperation, chartQueryParamsSchema, chartTimeUnits, querySchema, type ChartQueryParams } from "../../shared/schemas/workspace-query.js"
import { VERSION_READ_HEADER, versionQueryPageSchema } from "../../shared/schemas/workspace-versions.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const root = "/api/workspaces"
const chart = {
    id: "trend", type: "chart", title: "订单趋势", queryId: "orders", chartType: "line", xField: "period", yField: "people",
}
function fixed(from: string, to: string) {
    return { range: { type: "fixed" as const, from, to } }
}
const day = fixed("2026-01-01", "2026-01-01")
const range = fixed(day.range.from, "2026-04-01")
const row = (period: string, people: number, total: number) => ({ period, people, total })

function daily(datasourceId: string) {
    return querySchema.parse({
        id: "orders", table: "orders", datasourceId, fields: ["period", "people", "total"], operation: queryOperation,
        inputs: ["placed", "buyer", "state"],
        sql: `SELECT DATE(placed) AS period, COUNT(DISTINCT buyer) AS people, SUM(amount) AS total
            FROM orders WHERE state = :state GROUP BY DATE(placed) HAVING SUM(amount) >= 10 ORDER BY period`,
        parameters: { state: "paid" },
        timeAxis: { unit: "day", field: "placed", as: "period" },
        annotations: { dimensions: ["period"], measures: [{ fn: "countDistinct", field: "buyer", as: "people" }, { fn: "sum", field: "amount", as: "total" }] },
        limit: 2,
    })
}

async function setup(t: TestContext) {
    const { app, directory, createSource, login } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "orders.sqlite")
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE orders (placed DATETIME, buyer INTEGER, amount INTEGER, state TEXT, secret DATETIME);
            INSERT INTO orders (placed, buyer, amount, state) VALUES
              ('2025-12-31 23:15:00', 1, 10, 'paid'),
              ('2026-01-01 00:00:00', 1, 20, 'paid'),
              ('2026-01-01 23:59:59.999', 2, 30, 'paid'),
              ('${new Date(2026, 0, 1, 22, 45).toISOString()}', 1, 40, 'paid'),
              ('2026-01-04 08:00:00', 2, 50, 'paid'),
              ('2026-01-05 08:00:00', 3, 60, 'paid'),
              ('2026-03-31 23:59:59', 2, 70, 'paid'),
              ('2026-04-01 00:00:00', 1, 80, 'paid'),
              ('2026-01-01 10:00:00', 9, 99999, 'cancelled'),
              ('2027-01-01 10:00:00', 9, 1, 'paid');
        `)
    } finally {
        db.close()
    }
    const datasourceId = await createSource(cookie, "Orders", path)
    const headers = { ...WRITE_HEADERS, cookie, "x-shuriva-page-info": "1" }
    const post = (url: string, payload: object, extra = {}) =>
        app.inject({ method: "POST", url, payload, headers: { ...headers, ...extra } })
    const query = daily(datasourceId)
    const document = {
        version: 3, title: "订单", queries: [query],
        components: [chart, { id: "list", type: "table", title: "订单表", queryId: query.id }],
    }
    const initialDocument = {
        ...document, queries: [{ ...query, sql: query.sql!.replace("GROUP BY", "AND buyer = 1 GROUP BY") }],
    }
    const saved = await post(root, { document, initialDocument })
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const url = root + "/" + id
    const request = { revision, componentId: chart.id }
    const read = async (options?: ChartQueryParams) => {
        const reply = await post(url + "/query", { ...request, params: { chart: options } })
        assert.equal(reply.statusCode, 200, reply.body)
        assert.equal(reply.headers["x-shuriva-time-zone"], Intl.DateTimeFormat().resolvedOptions().timeZone)
        assert.ok(Number.isFinite(Date.parse(String(reply.headers.date))))
        return reply.json()
    }
    return { app, headers, url, post, read, query, document, request }
}

test("SQLite recomputes chart groups over the filtered source rows before HAVING, limit and the hasMore probe", async (t) => {
    // The SQLite child must inherit Node's calendar even on a Windows host
    // using a different OS time zone.
    const zone = process.env.TZ
    process.env.TZ = "America/New_York"
    t.after(() => {
        if (zone === undefined) delete process.env.TZ
        else process.env.TZ = zone
    })
    const { read, post, document, query, url, request } = await setup(t)
    const dailyPage = { rows: [row("2025-12-31", 1, 10), row("2026-01-01", 2, 90)], hasMore: true }
    const [original, monday, monthly, quarterly, yearly, singleDay, empty] = await Promise.all([
        read(), read({ unit: "week", ...range }), read({ unit: "month", ...range }), read({ unit: "quarter", ...range }),
        read({ unit: "year" }), read({ ...day, unit: "day" }), read({ ...fixed("2026-01-02", "2026-01-03"), unit: "day" }),
    ])
    assert.deepEqual(original, dailyPage)
    assert.deepEqual(monday, { rows: [row("2025-12-29", 2, 140), row("2026-01-05", 1, 60)], hasMore: true })
    assert.deepEqual(monthly, { rows: [row("2026-01-01", 3, 200), row("2026-03-01", 1, 70)], hasMore: true })
    assert.deepEqual(quarterly, { rows: [row("2026-01-01", 3, 270), row("2026-04-01", 1, 80)], hasMore: false })
    assert.deepEqual(yearly, { rows: [row("2025-01-01", 1, 10), row("2026-01-01", 3, 350)], hasMore: false })
    assert.deepEqual(singleDay, { rows: [row("2026-01-01", 2, 90)], hasMore: false })
    assert.deepEqual(empty, { rows: [], hasMore: false })
    const preview = await post(root + "/preview", {
        document: { ...document, queries: [{ ...query, limit: 24 }] },
        componentId: chart.id, params: { chart: { ...day, unit: "hour" } },
    })
    const { calendar, ...page } = preview.json()
    assert.equal(calendar.keys.length, 24)
    assert.equal(calendar.keys[0], "2026-01-01 00:00:00")
    assert.deepEqual(page, { rows: [
        row("2026-01-01 00:00:00", 1, 20), row("2026-01-01 22:00:00", 1, 40), row("2026-01-01 23:00:00", 1, 30),
    ], hasMore: false })
    assert.deepEqual((await post(url + "/query", { ...request, componentId: "list" })).json(),
        { ...dailyPage, filterOptions: [{ field: "period", date: true }], defaultSorts: [{ field: "period", direction: "asc" }] })
    assert.deepEqual((await post(url + "/query", request, { "x-shuriva-page-info": "0" })).json(), { rows: original.rows })
    const historical = await post(url + "/versions/query", {
        ...request, targetRevision: 0, params: { chart: { ...range, unit: "quarter" } },
    }, { [VERSION_READ_HEADER]: randomUUID() })
    const prior = versionQueryPageSchema.parse(historical.json())
    assert.deepEqual(prior.rows, [row("2026-01-01", 1, 60), row("2026-04-01", 1, 80)])
    assert.equal(prior.hasMore, false)
})

test("chart options reject raw fields, unauthenticated or stale reads, foreign bindings and out-of-scope inputs", async (t) => {
    const { app, headers, url, post, document, query, request } = await setup(t)
    const path = url + "/query"
    const params = { chart: { unit: "month" } }
    const payload = { ...request, params }
    assert.equal((await app.inject({ method: "POST", url: path, headers: WRITE_HEADERS, payload })).statusCode, 401)
    assert.equal((await post(path, { ...payload, revision: 999 })).statusCode, 409)
    assert.equal((await post(path, payload, { "x-shuriva-page-info": "total" })).statusCode, 400)
    assert.equal((await post(path, { ...payload, componentId: "list" })).statusCode, 400)
    for (const invalid of [
        { unit: "hour", anchor: Date.now(), compare: "year", range: { type: "rolling", unit: "hour", count: 24 } },
        { unit: "day", range: day.range, anchor: Date.now() }, { ...day, clip: { from: day.range.from, to: day.range.to } },
        {}, { unit: "min" }, { unit: "day", field: "secret" }, { ...day, sql: "select *" }, { from: day.range.from }, { to: day.range.to },
        { from: day.range.from, to: day.range.to }, fixed("0000-01-01", "2026-01-02"), fixed(day.range.from, "2026-02-29"), fixed("2026-01-02", day.range.to),
        fixed("2026-01-01T00:00:00Z", day.range.to), fixed(day.range.from, "2026-01-01' OR TRUE --"),
    ]) {
        const response = await post(path, { ...request, params: { chart: invalid } })
        assert.equal(response.statusCode, 400, response.body)
        assert.doesNotMatch(response.body, /"rows"|99999/)
    }
    for (const extra of [{ offset: 1 }, { table: { pageSize: 20 } }, { orderBy: { field: "period", direction: "asc" } }, { controls: { x: 1 } }]) {
        assert.equal((await post(path, { ...request, params: { ...params, ...extra } })).statusCode, 400)
    }
    const preview = (change: object, xField = chart.xField) => post(root + "/preview", {
        document: { ...document, queries: [{ ...query, ...change }], components: [{ ...chart, xField }] },
        params: { chart: day }, componentId: chart.id,
    })
    assert.equal((await preview({}, "total")).statusCode, 400)
    assert.equal((await preview({ timeAxis: undefined, annotations: { ...query.annotations, dimensions: ["placed"] }, fields: ["placed", "people", "total"] }, "placed")).statusCode, 400)
    assert.equal((await preview({ filters: [{ field: "state", operator: "eq", value: "paid" }] })).statusCode, 400)
    assert.equal((await preview({ parameters: { state: "paid" } })).statusCode, 200)
    const scope = await app.inject({
        method: "PUT", headers, url: "/api/datasources/" + query.datasourceId + "/metadata",
        payload: { revision: 1, tables: [], relations: [], access: { version: 3, tables: [
            { name: query.table, columns: ["buyer", "amount", "state", "placed"].map(readableField) },
        ] } },
    })
    assert.equal(scope.statusCode, 200, scope.body)
    const hidden = await preview({ timeAxis: { ...query.timeAxis, field: "secret" } })
    assert.equal(hidden.statusCode, 403, hidden.body)
    assert.doesNotMatch(hidden.body, /"rows"|99999/)
})

test("grouped tables and analytical charts receive independent reads at every supported grain", async (t) => {
    const propose = scriptProposals(t)
    const prior = process.env.SHURIVA_BROWSER_TRANSFORMS
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    t.after(() => {
        if (prior === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS
        else process.env.SHURIVA_BROWSER_TRANSFORMS = prior
    })
    const { app, headers, url, post, request, document } = await setup(t)
    const ask = { [TRANSFORM_READ_HEADER]: "1", [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL }
    const grouped = document.queries[0]!
    const autoTable = await post(root + "/preview", {
        document: { ...document, queries: [{ ...grouped, timeAxis: { field: "placed", as: "period" } }],
            components: [{ ...document.components[1], period: { field: "placed", range: day.range } }] },
        componentId: "list",
    }, ask)
    assert.equal(autoTable.statusCode, 200, autoTable.body)
    assert.ok(autoTable.json().rows.length)
    assert.ok(autoTable.json().transformRead)
    const read = (unit: string, revision = request.revision) =>
        post(url + "/query", { ...request, revision, params: { chart: { ...day, unit } } }, ask)
    const analysis = await post(root + "/preview", {
        document: { ...document, components: [{ ...chart, analysis: { summary: true } }] }, componentId: chart.id,
    }, ask)
    assert.equal(analysis.statusCode, 200, analysis.body)
    assert.ok(analysis.json().rows.length)
    assert.ok(analysis.json().transformRead)
    const token = (await read("day")).json().transformRead
    assert.ok(token)
    const changed = await read("month")
    assert.equal(changed.statusCode, 200, changed.body)
    assert.ok(changed.json().transformRead)
    const candidate = {
        componentId: chart.id, source: "opaque bytes", confirmed: true,
        spec: { version: 1, kind: "browser-js", target: chart.yField, scope: "value", output: "text" },
    }
    const trial = await post(root + "/transforms/trial", propose.withProposal({ ...candidate, read: token }), ask)
    assert.equal(trial.statusCode, 200, trial.body)
    assert.deepEqual(trial.json().fields, [chart.yField])
    const change = { ...candidate, action: "apply", priorDigest: null, trial: trial.json().trial }
    const saved = await app.inject({
        method: "PUT", url, headers: { ...headers, ...ask },
        payload: { revision: request.revision, document, transformChanges: [change] },
    })
    assert.equal(saved.statusCode, 200, saved.body)
    assert.ok((await read("day", saved.json().revision)).json().transformRead)
    const clipped = await post(url + "/query", { ...request, revision: saved.json().revision,
        params: { chart: { ...day, clip: { key: "2026-01-01 23:00:00", unit: "hour" } } } }, ask)
    assert.equal(clipped.statusCode, 200, clipped.body)
    const regrouped = await read("month", saved.json().revision)
    assert.equal(regrouped.statusCode, 200, regrouped.body)
    const lease = (read: string) => post(root + "/transforms/run", {
        componentId: chart.id, target: chart.yField, digest: trial.json().digest, read,
    }, ask)
    assert.equal((await lease(token)).statusCode, 409)
    assert.equal((await lease(regrouped.json().transformRead)).statusCode, 200)
    assert.equal((await read("invalid", saved.json().revision)).statusCode, 400)
})

test("time SQL uses validated units, bound dates and one stable group expression in every dialect", () => {
    const id = randomUUID()
    const query = daily(id)
    const tables: TableInfo[] = [{ name: query.table, columns: [
        { name: "state", type: "text" }, { name: "buyer", type: "integer" },
        { name: "placed", type: "timestamp" }, { name: "amount", type: "integer" },
    ] }]
    const config = { host: "localhost", database: "db", user: "reader", password: "", ssl: false }
    const sources: Datasource[] = [
        { id, name: "SQLite", engine: "sqlite", config: { path: "test" } },
        { id, name: "PostgreSQL", engine: "postgresql", config: { ...config, schema: "public", port: 5432 } },
        { id, name: "MySQL", engine: "mysql", config: { ...config, port: 3306 } },
    ]
    assert.ok(chartQueryParamsSchema.safeParse(fixed("2024-02-29", "2024-02-29")).success)
    for (const source of sources) {
        const zonedTables = tables.map(table => ({ ...table, columns: table.columns.map(column =>
            column.name === "placed" && source.engine === "postgresql" ? { ...column, type: "timestamptz" } : column) }))
        assert.equal(compileQuery(source, query, zonedTables, "rows").calendarZone,
            source.engine === "sqlite" ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone)
        const anchored = { unit: "hour", range: { type: "rolling", unit: "minute", count: 90 },
            anchor: new Date(2026, 0, 1, 10, 15, 0, 123).getTime(), compare: "previous" } as const
        const aligned = compileQuery(source, query, zonedTables, "rows", [], { chart: anchored })
        assert.match(aligned.sql, /GROUP BY 1 HAVING/)
        assert.doesNotMatch(aligned.sql, /2026|paid|10:15/)
        assert.deepEqual(aligned.parameters.filter(p => typeof p === "string" && / \d\d:00:00$/.test(p)), [
            "2026-01-01 08:00:00", "2026-01-01 09:00:00", "2026-01-01 10:00:00",
        ])
        assert.equal(aligned.parameters.at(-1), 10)
        if (source.engine === "postgresql") {
            assert.deepEqual([...aligned.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1])),
                aligned.parameters.map((_, i) => i + 1))
        } else assert.equal(aligned.sql.split("?").length - 1, aligned.parameters.length)
        const groups = new Set<string>()
        for (const unit of chartTimeUnits) {
            const { sql, parameters } = compileQuery(source, query, tables, "rows", [], { chart: { ...day, unit }, pageInfo: true })
            const bounds = [day.range.from, "2026-01-02"].flatMap(date => {
                const instant = new Date(date + "T00:00:00")
                return source.engine === "mysql" ? [instant.getTime() / 1000] as (number | string)[]
                    : source.engine === "sqlite" ? [instant.toISOString(), date] : [date]
            })
            assert.deepEqual(parameters, [...bounds, "paid", 10])
            assert.ok(!sql.includes(day.range.from))
            const normalized = sql.replaceAll("`", '"')
            assert.match(normalized, / GROUP BY 1 HAVING /)
            const group = normalized.match(/FROM \(SELECT (.+?) AS "period"/)?.[1]
            assert.ok(group)
            groups.add(group)
            assert.match(normalized, /ORDER BY "period" ASC.*LIMIT 3 OFFSET 0$/)
            if (source.engine === "postgresql") {
                assert.match(normalized, /WHERE "placed" >= \$1 AND "placed" < \$2.*WHERE \("orders"\."state" = \$3/)
                assert.match(normalized, /HAVING \(SUM\("orders"\."amount"\) >= .*\$4/)
            } else {
                assert.match(normalized, /WHERE .*"placed".* >= .* AND .*"placed".* < .*WHERE \("orders"\."state" = \?\) GROUP BY/)
            }
        }
        assert.equal(groups.size, chartTimeUnits.length)
        const raw = { unit: "day'); SELECT 1 --" } as unknown as ChartQueryParams
        assert.throws(() => compileQuery(source, query, tables, "rows", [], { chart: raw }))
        assert.throws(() => compileQuery(source, query, tables, "count", [], { chart: day }))
        assert.throws(() => compileQuery(source, query, tables, "rows", [], { chart: day, table: { pageSize: 1 } }))
    }
})
