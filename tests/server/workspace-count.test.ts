import { strict as assert } from "node:assert"
import { renameSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { datasourceInputSchema } from "../../shared/schemas/datasource.js"
import { compileQuery } from "../../server/datasources/query.js"
import { querySchema } from "../../shared/schemas/workspace.js"
import { createWorkspaceScenarioData } from "../fixtures/workspace-scenario-data.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("workspace counts use shared filters and fixed conditions across all pages of the bound SQLite source", async (t) => {
    const { app, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const { ordersPath, servicesPath } = createWorkspaceScenarioData(directory)
    const ordersId = await createSource(cookie, "订单", ordersPath)
    const inventoryId = await createSource(cookie, "库存", servicesPath)
    const table = {
        id: "orders",
        type: "table",
        title: "订单",
        queryId: "orders",
        pageFilters: [
            { id: "state", label: "状态", field: "fulfillment_state", operator: "eq", valueType: "text" },
            { id: "date", label: "下单日期", field: "placed_day", operator: "range", valueType: "date" },
        ],
        controls: [
            { id: "search", label: "订单号", field: "reference_code", operator: "contains", valueType: "text" },
        ],
    }
    const count = {
        id: "total",
        type: "count",
        title: "订单数",
        queryId: "orders",
        pageFilters: table.pageFilters,
    }
    const stock = { id: "stock", type: "count", title: "库存记录数", queryId: "inventory" }
    const document = {
        version: 2,
        title: "计数验收",
        queries: [
            {
                id: "orders",
                datasourceId: ordersId,
                table: "sales_orders",
                fields: ["reference_code"],
                inputs: ["fulfillment_state", "placed_day"],
                limit: 1,
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT reference_code FROM sales_orders WHERE fulfillment_state <> :p0 ORDER BY reference_code ASC",
                parameters: {"p0":"archived"},
            },
            {
                id: "inventory",
                datasourceId: inventoryId,
                table: "inventory",
                fields: ["sku_code"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT sku_code FROM inventory",
            },
        ],
        components: [table, count, stock],
    }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: { cookie, ...WRITE_HEADERS }, payload })
    const previewUrl = "/api/workspaces/preview"
    const shared = { controls: { state: "open", date: { from: "2026-06-01", to: "2026-06-03" } } }
    const preview = await post(previewUrl, { document, componentId: "total", params: shared })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.deepEqual(preview.json().rows, [{ count: 2 }])

    const saved = await post("/api/workspaces", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const queryUrl = `/api/workspaces/${id}/query`
    const run = (componentId: string, params = {}) => post(queryUrl, { componentId, params, revision })
    const rows = async (componentId: string, params = {}) => {
        const response = await run(componentId, params)
        assert.equal(response.statusCode, 200, response.body)
        return response.json().rows
    }
    assert.deepEqual(await rows("total"), [{ count: 4 }])
    assert.deepEqual(await rows("orders", { ...shared, offset: 0 }), [{ reference_code: "SO-002" }])
    assert.deepEqual(await rows("orders", { ...shared, offset: 1 }), [{ reference_code: "SO-005" }])
    assert.deepEqual(await rows("total", shared), preview.json().rows)
    assert.deepEqual(await rows("total", { controls: { state: "archived" } }), [{ count: 0 }])
    const unauthorized = await app.inject({
        method: "POST",
        url: queryUrl,
        headers: WRITE_HEADERS,
        payload: { revision, componentId: "total" },
    })
    assert.equal(unauthorized.statusCode, 401)
    for (const params of [{ offset: 0 }, { orderBy: { field: "reference_code", direction: "asc" } }, { controls: { search: "SO-002" } }]) {
        assert.equal((await run("total", params)).statusCode, 400)
    }
    const wrongSource = { ...count, queryId: "inventory" }
    assert.equal((await post("/api/workspaces", { ...document, components: [table, wrongSource, stock] })).statusCode, 400)
    renameSync(ordersPath, `${ordersPath}.offline`)
    assert.equal((await run("total")).statusCode, 503)
    assert.deepEqual(await rows("stock"), [{ count: 4 }])
})

test("a count card intersects its own conditions with the query and shared controls without changing its table or sibling", async (t) => {
    const { app, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const file = join(directory, "orders.sqlite")
    const db = new Database(file)
    try {
        db.exec(`CREATE TABLE orders (
            id INTEGER PRIMARY KEY, store TEXT, payment TEXT, visible INTEGER, active BOOLEAN DEFAULT 1,
            ordered DATE DEFAULT '2026-12-11', amount DECIMAL(12,2) DEFAULT 3.25, recorded TIMESTAMP
        )`)
        const insert = db.prepare("INSERT INTO orders(store, payment, visible) VALUES (?, ?, ?)")
        for (const [store, pending] of [["A", 21], ["B", 20]] as const) {
            for (let index = 0; index < 26; index++) insert.run(store, index < pending ? "pending" : "paid", 1)
            insert.run(store, "pending", 0)
        }
    } finally {
        db.close()
    }
    const datasourceId = await createSource(cookie, "orders", file)
    const query = {
        id: "q",
        datasourceId,
        table: "orders",
        fields: ["id"],
        limit: 20,
        inputs: ["store", "payment", "amount", "active", "ordered", "recorded"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id FROM orders WHERE visible = :p0 ORDER BY id ASC",
        parameters: {"p0":1},
    }
    const table = {
        id: "orders", type: "table", title: "订单", queryId: query.id,
        pageFilters: [{ id: "store", label: "门店", field: "store", operator: "eq", valueType: "text" }],
    }
    const total = { id: "all", type: "count", title: "全部", queryId: query.id, pageFilters: table.pageFilters }
    const filter = { field: "payment", operator: "eq", value: "pending" }
    const pending = { ...total, id: "pending", title: "待付款", filters: [filter], display: { type: "threshold-alert", props: { threshold: 20 } } }
    const document = { version: 2, title: "门店订单", queries: [query], components: [table, total, pending] }
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers: { cookie, ...WRITE_HEADERS }, payload })
    const preview = (payload: object, params = {}) => post("/api/workspaces/preview", { document: payload, componentId: pending.id, params })
    const storeA = { controls: { store: "A" } }
    const previewResult = await preview(document, storeA)
    assert.equal(previewResult.statusCode, 200, previewResult.body)
    assert.deepEqual(previewResult.json().rows, [{ count: 21 }])
    const saved = await post("/api/workspaces", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json()
    const reopened = await app.inject({ url: `/api/workspaces/${id}`, headers: { cookie } })
    assert.deepEqual(reopened.json().document.components[2], pending)
    const run = (componentId: string, params: object) => post(`/api/workspaces/${id}/query`, { componentId, params, revision })
    const rows = async (componentId: string, params: object) => {
        const result = await run(componentId, params)
        assert.equal(result.statusCode, 200, result.body)
        return result.json().rows
    }
    assert.equal((await rows(table.id, storeA)).length, 20)
    assert.deepEqual(await rows(total.id, storeA), [{ count: 26 }])
    assert.equal((await rows(table.id, { ...storeA, offset: 20 })).length, 6)
    assert.deepEqual(await rows(pending.id, storeA), [{ count: 21 }])
    assert.deepEqual(await rows(pending.id, { controls: { store: "B" } }), [{ count: 20 }])
    assert.deepEqual(await rows(pending.id, {}), [{ count: 41 }])
    assert.deepEqual(await rows(pending.id, { controls: { store: "C" } }), [{ count: 0 }])
    assert.equal((await run(pending.id, { filters: [] })).statusCode, 400)

    // The page control reserves one slot. SQL predicates are validated separately.
    const withFilters = (filters: object[]) => ({ ...document, components: [table, total, { ...pending, filters }] })
    assert.equal((await preview(withFilters(Array(19).fill(filter)))).statusCode, 200)
    for (const filters of [[{ ...filter, field: "missing" }], [{ ...filter, operator: "contains", value: 5 }], Array(20).fill(filter)]) {
        const invalid = withFilters(filters)
        assert.equal((await preview(invalid)).statusCode, 400)
        assert.equal((await post("/api/workspaces", invalid)).statusCode, 400)
    }
    for (const [field, value] of [
        ["payment", 0], ["payment", false], ["id", 1.25], ["id", true], ["amount", "not-a-number"],
        ["active", "false"], ["ordered", "2026-02-30"], ["recorded", "2026-12-11T10:00:00"],
    ] as const) {
        const invalid = withFilters([{ field, operator: "eq", value }])
        const result = await preview(invalid)
        assert.equal(result.statusCode, 400)
        assert.equal(result.json().code, "workspace_invalid_count_filter")
        assert.equal((await post("/api/workspaces", invalid)).statusCode, 400)
    }
    for (const [field, value, count] of [
        ["id", "1", 1], ["id", "9223372036854775807", 0], ["amount", "3.250", 52], ["payment", "", 0],
        ["active", true, 52], ["ordered", "2026-12-11", 52], ["recorded", null, 52],
    ] as const) {
        const result = await preview(withFilters([{ field, operator: "eq", value }]))
        assert.equal(result.statusCode, 200, result.body)
        assert.deepEqual(result.json().rows, [{ count }])
    }
    // Persisted conditions cannot bypass the binding checks.
    const legacyQuery = { ...query, filters: [{ field: "payment", operator: "eq", value: 0 }] }
    assert.equal((await post("/api/workspaces", { ...document, queries: [legacyQuery], components: [table, total] })).statusCode, 400)

    const changed = new Database(file)
    try {
        changed.exec("ALTER TABLE orders RENAME COLUMN payment TO previous_payment; ALTER TABLE orders ADD payment INTEGER")
    } finally {
        changed.close()
    }
    const stale = await run(pending.id, {})
    assert.equal(stale.statusCode, 400)
    assert.equal(stale.json().code, "workspace_invalid_count_filter")
})

test("remote dialects count the SQL result with bound parameters and no page restriction", () => {
    const id = "51d8c0b9-2f42-4b76-8ddb-12235e158f79"
    const query = querySchema.parse({
        id: "q",
        datasourceId: id,
        table: "orders",
        fields: ["status"],
        filters: [],
        limit: 1,
        offset: 2,
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT status FROM orders WHERE status = :p0 ORDER BY status DESC",
        parameters: {"p0":"open"},
    })
    const config = { host: "localhost", database: "db", user: "reader", password: "" }
    for (const engine of ["postgresql", "mysql"] as const) {
        const input = { engine, name: "test", config: { ...config, port: engine === "mysql" ? 3306 : 5432 } }
        const source = { ...datasourceInputSchema.parse(input), id }
        const compiled = compileQuery(source, query, [{ name: "orders", columns: [{ name: "status", type: "text" }] }], "count")
        assert.deepEqual(compiled.parameters, ["open"])
        assert.match(compiled.sql, /^SELECT .*COUNT\(\*\) AS [`"]count[`"] FROM \(SELECT /)
        assert.match(compiled.sql, engine === "mysql" ? /`orders`\.`status` = \?/ : /"orders"\."status" = \$1/)
        assert.doesNotMatch(compiled.sql, /\b(LIMIT|OFFSET)\b/i)
    }
})
