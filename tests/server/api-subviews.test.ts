import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { parse } from "csv-parse/sync"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { apiFixture, operation } from "../fixtures/api-origin.js"

const controls = { area: "East" }
const pageFilters = [{ id: "area", field: "region", label: "区域", valueType: "text", operator: "eq" }]
const products = [
    ["a", "Open", "East", 10], ["b", "Open", "West", 5], ["c", "Closed", "East", 8],
    ["d", "Open", "East", 20], ["e", "Open", "East", 1],
].map(([name, state, region, amount]) => ({ name, state, region, amount, price: 1, privateValue: "unrequested" }))

async function setup(t: TestContext, kind: "chart" | "metric" | "count") {
    const { app, source, save, calls, headers, login } = await apiFixture(t, url => {
        const page = Number(new URL(url, "http://localhost").searchParams.get("page"))
        return { items: products.slice((page - 1) * 2, page * 2), total: products.length }
    })
    const op = operation({ fields: ["name", "state", "region", "amount", "price", "privateValue"].map(key =>
        ({ key, type: key === "amount" || key === "price" ? "integer" : "string", path: [key], ai: key !== "privateValue" })),
        inputs: [{ key: "page", type: "integer" }, { key: "size", type: "integer", choices: ["2"] },
            { key: "account", type: "string", required: true }],
        page: { kind: "page", position: "page", size: "size", total: ["total"] } })
    const { id, revisions, url } = await save({ ...source, operations: [op] })
    const base = { datasourceId: id, table: op.id, operation: queryOperation, api: { revision: revisions[op.id] } }
    const owner = { id: "owner", type: kind, title: "订单", queryId: "main", pageFilters,
        ...(kind === "chart" ? { chartType: "bar", xField: "category", yField: "total" } :
            kind === "metric" ? { field: "total" } : { filters: [{ field: "amount", operator: "gte", value: 9 }] }) }
    const where = " FROM directory WHERE amount > :min"
    const main = { ...base, id: owner.queryId, inputs: ["region"], parameters: { min: 2 },
        ...(kind === "chart" ? { sql: "SELECT state AS category, SUM(amount) AS total" + where + " GROUP BY state",
            fields: ["category", "total"], annotations: { dimensions: ["category"], measures: [{ field: "amount", fn: "sum", as: "total" }] } } :
            kind === "metric" ? { sql: "SELECT SUM(amount) AS total" + where, fields: ["total"] } :
                { sql: "SELECT amount" + where, fields: ["amount"] }) }
    const child = { id: "items", type: "table", title: "订单列表", queryId: "detail",
        subview: { ownerId: owner.id, event: kind === "chart" ? "point" : "inspect", mode: "drawer", title: "来源明细" } }
    const detail = { ...base, id: child.queryId, limit: 1, fields: ["label"], sql: "SELECT name AS label FROM directory" }
    const document = { version: 3, title: "订单汇总", queries: [main, detail], components: [owner, child] }
    const post = (path: string, payload: object, cookie = headers.cookie) => app.inject({
        method: "POST", headers: { ...headers, cookie }, url: "/api/workspaces" + path, payload,
    })
    const created = await post("", document)
    assert.equal(created.statusCode, 201, created.body)
    const { id: workspaceId, revision } = created.json()
    const scope = { kind: "saved", id: workspaceId, revision }
    const inputs = { account: "private-account" }
    const parent = { scope, componentId: owner.id, runtime: { controls }, params: { inputs }, automatic: false }
    const runtime = kind === "chart" ? { link: { componentId: owner.id, value: "Open", controls } } : { controls }
    const initial = await post("/api/read", parent)
    assert.equal(initial.statusCode, 200, initial.body)
    assert.doesNotMatch(initial.body, /unrequested|label|private-account/)
    assert.equal(calls.length, 3)
    const { snapshotId, rows } = initial.json()
    const request = { ...parent, componentId: child.id, snapshotId, runtime }
    return { post, parent, request, runtime, rows, calls, login, document, op, url, app, source, headers }
}

test("a chart point, local filters, pagination, SQL and exports stay on the same authorized API snapshot", async t => {
    const { post, request, parent, runtime, rows, calls, login, document } = await setup(t, "chart")
    assert.deepEqual(rows, [{ category: "Closed", total: 8 }, { category: "Open", total: 30 }])
    const read = (patch = {}) => post("/api/read", { ...request, ...patch })
    const result = await read()
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json().rows, [{ label: "a" }])
    assert.equal(result.json().total, 2)
    assert.equal(result.json().snapshotId, request.snapshotId)
    assert.deepEqual((await read({ runtime: { ...runtime, offset: 1 } })).json().rows, [{ label: "d" }])
    const search = { fields: ["label"], value: "d" }
    assert.deepEqual((await read({ runtime: { ...runtime, table: { search } } })).json().rows, [{ label: "d" }])
    const sorted = { ...runtime, orderBy: { field: "label", direction: "desc" } }
    assert.deepEqual((await read({ runtime: sorted })).json().rows, [{ label: "d" }])
    const { scope, componentId, snapshotId } = request
    const sql = await post("/query-details", { ...scope, componentId, params: runtime, mode: "page" })
    assert.equal(sql.statusCode, 200, sql.body)
    assert.match(sql.json().sql, /state/)
    assert.doesNotMatch(sql.body, /East|Open|__pos|private-account|unrequested|privateValue/)
    const binding = { revision: scope.revision, componentId, params: runtime, api: { snapshotId, inputs: request.params.inputs } }
    const path = "/" + scope.id + "/export"
    const options = await post(path + "-options", binding)
    assert.equal(options.statusCode, 200, options.body)
    assert.deepEqual(options.json().fields, ["label"])
    const download = { ...binding, scope: "all", format: "csv", token: options.json().token, fields: ["label"] }
    const exported = await post(path, download)
    assert.equal(exported.statusCode, 200, exported.body)
    assert.deepEqual(parse(exported.body, { bom: true }), [["label"], ["a"], ["d"]])
    for (const patch of [{ snapshotId: undefined }, { automatic: true }, { refresh: true }, { runtime: {} },
        { params: { inputs: { account: "other" } } }, { runtime: { link: { ...runtime.link, componentId: "items" } } }]) {
        assert.ok((await read(patch)).statusCode >= 400)
    }
    assert.ok((await post("/api/read", request, await login())).statusCode >= 400)
    const [main, detail] = document.queries
    const unsafe = { ...document, queries: [main, { ...detail, sql: "SELECT privateValue AS label FROM directory" }] }
    assert.ok((await post("", unsafe)).statusCode >= 400)
    const doubled = { ...detail, sql: "SELECT name AS label FROM directory UNION ALL SELECT name AS label FROM directory" }
    const ambiguous = await post("", { ...document, queries: [main, doubled] })
    assert.equal(ambiguous.statusCode, 400, ambiguous.body)
    assert.match(ambiguous.body, /唯一且明确的基表引用/)
    const [chart, table] = document.components
    const aggregate = { ...chart, pageFilters: [{ ...pageFilters[0], field: "total", valueType: "number", operator: "eq" }] }
    const unsupported = await post("", { ...document, components: [aggregate, table] })
    assert.equal(unsupported.statusCode, 400, unsupported.body)
    assert.match(unsupported.body, /图表点选要求/)
    assert.equal(calls.length, 3)
    assert.equal((await post("/api/read", { ...parent, refresh: true })).statusCode, 200)
    assert.ok((await read()).statusCode >= 400)
    assert.ok((await post(path, download)).statusCode >= 400)
    assert.equal(calls.length, 6)
})

for (const kind of ["metric", "count"] as const) test(kind + " details inherit SQL, page controls and fixed filters", async t => {
    const { post, request, rows, calls, runtime, op, url, app, source, headers, document } = await setup(t, kind)
    assert.deepEqual(rows, kind === "metric" ? [{ total: 38 }] : [{ count: 2 }])
    const result = await post("/api/read", { ...request, runtime: { ...runtime, table: { pageSize: 5 } } })
    assert.equal(result.statusCode, 200, result.body)
    assert.deepEqual(result.json().rows, (kind === "metric" ? ["a", "c", "d"] : ["a", "d"]).map(label => ({ label })))
    assert.ok((await post("/api/read", { ...request, snapshotId: undefined })).statusCode >= 400)
    if (kind === "count") {
        const [owner, detail] = document.queries
        const shadowed = { ...owner, sql: "SELECT price AS amount FROM directory WHERE amount > :min" }
        const invalid = await post("", { ...document, queries: [shadowed, detail] })
        assert.equal(invalid.statusCode, 400, invalid.body)
        assert.match(invalid.body, /原始字段/)
        const [card, rows] = document.components
        const controls = [{ id: "local", field: "amount", label: "金额", operator: "eq", valueType: "integer" }]
        const local = { ...document, components: [card, { ...rows, controls }] }
        const aliased = { ...detail, fields: ["amount"], sql: "SELECT price AS amount FROM directory" }
        const conflict = await post("", { ...local, queries: [owner, aliased] })
        assert.equal(conflict.statusCode, 400, conflict.body)
        assert.match(conflict.body, /原始字段/)
        const allowed = await post("", { ...local, queries: [owner, { ...aliased, sql: "SELECT amount FROM directory" }] })
        assert.equal(allowed.statusCode, 201, allowed.body)
    }
    const disabled = await app.inject({ method: "PUT", url, headers, payload: {
        source: { ...source, operations: [{ ...op, enabled: false }] }, revision: 1,
    } })
    assert.equal(disabled.statusCode, 200, disabled.body)
    assert.ok((await post("/api/read", request)).statusCode >= 400)
    assert.equal(calls.length, 3)
})
