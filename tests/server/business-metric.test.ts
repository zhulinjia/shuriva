import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { parse } from "csv-parse/sync"
import { buildMetricQuery } from "../../shared/business-metric.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { datasourceSchemaResponse } from "../../shared/schemas/datasource-metadata.js"
import { businessRuleSchema } from "../../shared/schemas/source-semantics.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { compileQuery } from "../../server/datasources/query.js"
import { validateWorkspaceForSave } from "../../server/workspaces/runtime.js"
import { ServiceError } from "../../server/errors.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

async function setup(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("unused", [])
    const change = (sql: string) => {
        const db = new Database(path)
        try { db.exec(sql) } finally { db.close() }
    }
    change(`
        CREATE TABLE sales (id INTEGER PRIMARY KEY, amount NUMERIC, stage TEXT, paidAt DATETIME, tenant TEXT);
        INSERT INTO sales VALUES
            (1, 12, 'private-stage', '2026-04-05 08:00:00', 'north'),
            (2, 99, 'pending', '2026-04-05 09:00:00', 'north'),
            (3, 15, 'private-stage', '2026-04-06 09:00:00', 'south');
    `)
    const datasourceId = await createSource(cookie, "sales", path)
    const url = "/api/datasources/" + datasourceId
    const schema = datasourceSchemaResponse.parse((await app.inject({ url: url + "/schema", headers })).json())
    const sales = schema.tables.find(table => table.name === "sales")!
    const rule = businessRuleSchema.parse({
        id: randomUUID(), table: "sales", field: "amount", label: "累计销售额", description: "已结算", unit: "元",
        status: "confirmed", fingerprint: sales.fingerprint,
        metric: { fn: "sum", timeField: "paidAt", filters: [{ field: "stage", operator: "eq", value: "private-stage" }] },
    })
    let revision = 0
    const put = async (changes: object = {}) => {
        const response = await app.inject({
            method: "PUT", url: url + "/metadata", headers,
            payload: { ...emptyDatasourcePreferences(), revision, semantics: [rule], ...changes },
        })
        if (response.statusCode === 200) revision = response.json().revision
        return response
    }
    const aggregate = buildMetricQuery(rule, datasourceId, "summary")
    const grouped = buildMetricQuery(rule, datasourceId, "byDay", true)
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "销售额", queries: [
            aggregate, grouped,
            ...["inspect", "point"].map(id => ({ id, datasourceId, table: "sales", fields: ["id", "amount"] })),
        ],
        components: [
            { id: "total", type: "metric", title: "销售额", queryId: aggregate.id, field: "metricValue" },
            { id: "rows", type: "table", title: "每日", queryId: grouped.id },
            { id: "chart", type: "chart", title: "趋势", queryId: grouped.id, xField: "metricDay", yField: "metricValue", chartType: "line" },
            ...["inspect", "point"].map(event => ({
                id: event, type: "table", title: "明细", queryId: event,
                subview: { ownerId: event === "point" ? "chart" : "total", event, mode: "drawer", title: "明细" },
            })),
        ],
    })
    const post = (target: string, payload: object) => app.inject({ method: "POST", url: "/api/workspaces" + target, headers, payload })
    const save = async () => {
        assert.equal((await put()).statusCode, 200)
        const response = await post("", document)
        assert.equal(response.statusCode, 201, response.body)
        assert.doesNotMatch(response.body, /private-stage/)
        const { id, revision } = response.json<{ id: string; revision: number }>()
        const send = (route: string, componentId: string, extra = {}) => post("/" + id + "/" + route, { revision, componentId, ...extra })
        const update = (change: object) => app.inject({
            method: "PUT", url: "/api/workspaces/" + id, headers, payload: { revision, document: { ...document, ...change } },
        })
        return { id, revision, send, update }
    }
    return { datasourceId, path, schema, rule, aggregate, put, document, post, save, change }
}

test("offline metrics allow only unrelated edits and are revalidated whenever the source responds", async t => {
    const { aggregate, datasourceId } = await setup(t)
    const other = randomUUID()
    const original = workspaceDocumentSchema.parse({ version: 2, title: "销售",
        queries: [aggregate, { id: "q", table: "logs", datasourceId: other, fields: ["id"] }],
        components: [{ id: "total", type: "metric", title: "销售额", queryId: aggregate.id, field: "metricValue" },
            { id: "list", type: "table", title: "记录", queryId: "q" }] })
    let offline = true
    const sources = {
        getPublic: (id: string) => ({ id, name: id, engine: "sqlite" as const }),
        async describe(id: string) {
            if (offline && id === datasourceId) throw new ServiceError("unavailable", "离线")
            return { tables: [{ name: "logs", columns: [{ name: "id", type: "INTEGER" }] }],
                preferences: emptyDatasourcePreferences(), warnings: [] }
        },
        async execute(): Promise<never> { throw Error("no reads") },
    }
    const changed = structuredClone(original)
    changed.components[1]!.title = "记录列表"
    const save = (doc: typeof original, restoring = false) =>
        validateWorkspaceForSave(sources, doc, new ReadActionCatalog(), original, restoring)
    assert.deepEqual((await save(changed)).datasourceIds.sort(), [datasourceId, other].sort())
    await assert.rejects(save(changed, true), { code: "unavailable" })
    const altered = structuredClone(changed)
    altered.components[0]!.title = "变更"
    await assert.rejects(save(altered), { code: "unavailable" })
    offline = false
    await assert.rejects(save(changed))
})

test("confirmed metric applies private filters to preview, saved rows, chart/card details and exports", async t => {
    const { save, post, document, aggregate } = await setup(t)
    const { id, revision, send } = await save()
    assert.doesNotMatch(JSON.stringify(document), /private-stage/)
    const preview = await post("/preview", { document, componentId: "total" })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.deepEqual(preview.json().rows, [{ metricValue: 27 }])
    const filtered = { ...aggregate, filters: [{ field: "tenant", operator: "eq", value: "north" }] }
    const narrowed = await post("/preview", { document: { ...document, queries: [filtered, ...document.queries.slice(1)] }, componentId: "total" })
    assert.deepEqual(narrowed.json().rows, [{ metricValue: 12 }])
    const daily = (await send("query", "rows")).json().rows
    assert.deepEqual(daily, [{ metricDay: "2026-04-05", metricValue: 12 }, { metricDay: "2026-04-06", metricValue: 15 }])
    const lines = await send("query", "inspect")
    assert.deepEqual(lines.json().rows, [{ id: 1, amount: 12 }, { id: 3, amount: 15 }])
    const point = await send("query", "point", { params: { link: { componentId: "chart", value: "2026-04-05" } } })
    assert.deepEqual(point.json().rows, [{ id: 1, amount: 12 }])
    const details = await post("/query-details", { kind: "saved", id, revision, mode: "rows", componentId: "total" })
    assert.equal(details.statusCode, 200, details.body)
    assert.match(details.json().sql, /WHERE .*stage.*= \?/)
    assert.doesNotMatch(details.body, /private-stage/)
    for (const [componentId, params] of [["inspect", {}], ["point", { link: { componentId: "chart", value: "2026-04-05" } }]]) {
        const detail = await post("/query-details", { kind: "saved", id, revision, mode: "rows", componentId, params })
        assert.equal(detail.statusCode, 200, detail.body)
        assert.match(detail.json().sql, /stage.*= \?/)
        assert.doesNotMatch(detail.body, /private-stage/)
    }
    const { fields, token } = (await send("export-options", "rows")).json()
    const exported = await send("export", "rows", { fields, token, scope: "all", format: "csv" })
    assert.equal(exported.statusCode, 200, exported.body)
    assert.deepEqual(parse(exported.body, { bom: true }), [["metricDay", "metricValue"], ["2026-04-05", "12"], ["2026-04-06", "15"]])
})

test("metric controls and private predicates share the filter budget before a workspace is accepted", async t => {
    const { post, document, aggregate, rule, put } = await setup(t)
    assert.equal((await put()).statusCode, 200)
    const card = document.components.find(c => c.id === "total")!
    const saveControl = (control: object) => post("", workspaceDocumentSchema.parse({
        ...document, queries: [aggregate], components: [{ ...card, pageFilters: [{ id: "f", label: "筛选", ...control }] }],
    }))
    const conflict = await saveControl({ field: "stage", valueType: "text", operator: "eq", defaultValue: "pending" })
    assert.equal(conflict.statusCode, 400)
    assert.doesNotMatch(conflict.body, /private-stage/)
    const filters = Array.from({ length: 19 }, (_, i) => ({ field: "stage", operator: "ne", value: "omit-" + i }))
    assert.equal((await put({ semantics: [{ ...rule, metric: { ...rule.metric, filters } }] })).statusCode, 200)
    assert.equal((await saveControl({ field: "id", valueType: "integer", operator: "range" })).statusCode, 400)
    assert.equal((await saveControl({ field: "id", valueType: "integer", operator: "eq" })).statusCode, 201)
    const extra = [{ field: "id", operator: "gt", value: 0 }, { field: "tenant", operator: "eq", value: "north" }]
    const cardDetail = workspaceDocumentSchema.parse({
        ...document, queries: [aggregate, { ...document.queries[2], filters: extra }],
        components: [card, document.components.find(c => c.id === "inspect")],
    })
    assert.equal((await post("", cardDetail)).statusCode, 400)
    assert.equal((await post("", document)).statusCode, 400) // the chart click reserves a two-sided date interval
})

test("metric confirmation checks operators, schema, AI and permissions before saving a definition", async t => {
    const { rule, put } = await setup(t)
    for (const patch of [
        { dictionary: [] }, { field: undefined }, { field: "stage" },
        { metric: { ...rule.metric, timeField: "stage" } },
        { metric: { ...rule.metric, filters: [{ field: "unknown", operator: "eq", value: null }] } },
        { metric: { ...rule.metric, filters: [{ field: "amount", operator: "contains", value: "1" }] } },
        { metric: { ...rule.metric, filters: [{ field: "id", operator: "gt", value: "invalid" }] } },
    ]) assert.equal((await put({ semantics: [{ ...rule, ...patch }] })).statusCode, 400)
    assert.equal((await put({ aiScope: { mode: "selected", tables: [{ name: "sales", columns: ["amount", "paidAt"] }] } })).statusCode, 400)
    for (const column of [{ name: "amount", aggregate: false }, { name: "stage", filter: false }, { name: "paidAt", mask: "full" }]) {
        assert.equal((await put({ access: { tables: [{ name: "sales", columns: [column] }] } })).statusCode, 400)
    }
    assert.equal((await put()).json().revision, 1)
})

test("metric references fail closed on tampering, direct compiler calls, drift, stale scope and all reads", async t => {
    const { save, post, document, aggregate, put, change, schema, path, datasourceId } = await setup(t)
    const { id, revision, send, update } = await save()
    const baseline = { id, revision }
    for (const nextId of [aggregate.id, "replacement"]) {
        const stripped = {
            ...document, queries: [{ ...aggregate, id: nextId, metricId: undefined }, ...document.queries.slice(1)],
            components: document.components.map(c => c.id === "total" ? { ...c, queryId: nextId } : c),
        }
        assert.equal((await post("/preview", { baseline, document: stripped, componentId: "total" })).statusCode, 400)
        assert.equal((await update(stripped)).statusCode, 400)
    }
    assert.throws(() => compileQuery({ id: datasourceId, engine: "sqlite", name: "sales", config: { path } }, aggregate, schema.tables))
    for (const patch of [
        { table: "records" }, { metricId: randomUUID() },
        { aggregates: [{ field: "id", fn: "sum", as: "metricValue" }] },
        { aggregates: [{ field: "amount", fn: "avg", as: "metricValue" }] },
        { filters: [{ field: "stage", operator: "eq", value: "pending" }] },
    ]) {
        const altered = { ...document, queries: [{ ...aggregate, ...patch }, ...document.queries.slice(1)] }
        assert.ok([400, 403].includes((await post("", altered)).statusCode))
        assert.ok([400, 403].includes((await post("/preview", { document: altered, componentId: "total" })).statusCode))
    }
    const deny = async () => {
        for (const response of [await send("query", "total"), await send("query", "inspect"), await send("export-options", "rows"),
            await post("/preview", { document, componentId: "total" }), await update({ title: "修改标题" })]) {
            assert.ok([400, 403].includes(response.statusCode), response.body)
            assert.doesNotMatch(response.body, /private-stage/)
        }
    }
    assert.equal((await put({ aiScope: { mode: "selected", tables: [{ name: "sales", columns: ["amount", "paidAt"] }] } })).statusCode, 200)
    await deny()
    assert.equal((await put({ access: { tables: [{ name: "sales", columns: [{ name: "stage", filter: false }] }] } })).statusCode, 200)
    await deny()
    assert.equal((await put({ access: { tables: [] } })).statusCode, 200)
    change("ALTER TABLE sales ADD COLUMN memo TEXT")
    await deny()
})
