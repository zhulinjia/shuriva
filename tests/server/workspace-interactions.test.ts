import { createApplication } from "../../server/application.js"
import { strict as assert } from "node:assert"
import { renameSync } from "node:fs"
import { test } from "node:test"
import Database from "better-sqlite3"
import {
    isSelectableParentKey, WORKSPACE_ROW_KEY_MAX_LENGTH, workspaceDocumentSchema, workspaceRowKeySchema,
    type WorkspaceRuntimeParams,
} from "../../shared/schemas/workspace.js"
import { recordKey } from "../../src/components/workspace-blocks/table/record-key.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { SavedQueries } from "../../server/workspaces/saved-queries.js"
import { createWorkspaceScenarioData } from "../fixtures/workspace-scenario-data.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("row selection rejects ambiguous or lossy keys while only details allow empty text keys", () => {
    for (const key of ["[二进制 · 2 字节]", "[二进制 · 0 字节]", "a\uFFFDb", "\0", "\uD800", "\uDFFF", 1.5, 2 ** 53]) {
        assert.equal(recordKey({ key }, "key"), undefined)
        assert.equal(workspaceRowKeySchema.safeParse(key).success, false)
        assert.equal(isSelectableParentKey(key), false)
    }
    for (const key of ["", "012", "订单📦", "9007199254740993", 0, Number.MAX_SAFE_INTEGER]) {
        assert.equal(recordKey({ key }, "key"), key)
        assert.equal(workspaceRowKeySchema.safeParse(key).success, true)
        assert.equal(isSelectableParentKey(key), key !== "")
    }
})

test("text row identities reject SQLite display collisions and have their own limit independent of filters", async (t) => {
    const { app, directory, login, createSource } = await createFixture(t)
    const { servicesPath } = createWorkspaceScenarioData(directory)
    const key = "x".repeat(WORKSPACE_ROW_KEY_MAX_LENGTH)
    const db = new Database(servicesPath)
    try {
        db.prepare("INSERT INTO member_cards VALUES (?, 'long key', 'gold')").run(key)
        db.exec(`INSERT INTO member_cards VALUES
            (X'0102', 'binary', 'gold'), ('[二进制 · 2 字节]', 'literal marker', 'gold'),
            (CAST(X'61FF62' AS TEXT), 'invalid utf8', 'gold'), ('a\uFFFDb', 'literal replacement', 'gold')`)
    } finally { db.close() }
    const cookie = await login()
    const datasourceId = await createSource(cookie, "cards", servicesPath)
    const document = {
        version: 2, title: "Cards",
        queries: [
            {
                id: "list",
                datasourceId,
                table: "member_cards",
                fields: ["card_no"], identity: "card_no",
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT card_no FROM member_cards",
            },
            {
                id: "detail",
                datasourceId,
                table: "member_cards",
                fields: ["card_no", "nickname"], identity: "card_no",
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT card_no, nickname FROM member_cards",
            },
        ],
        components: [
            { id: "list", queryId: "list", type: "table", title: "Cards" },
            { id: "detail", queryId: "detail", type: "detail", title: "Details", rowFrom: { componentId: "list", keyField: "card_no" } },
        ],
    }
    const preview = (rowKey: string) => app.inject({ method: "POST", url: "/api/workspaces/preview", headers: { ...WRITE_HEADERS, cookie },
        payload: { document, componentId: "detail", params: { rowKey } } })
    const listed = await app.inject({ method: "POST", url: "/api/workspaces/preview", headers: { ...WRITE_HEADERS, cookie },
        payload: { document, componentId: "list" } })
    assert.equal(listed.statusCode, 200, listed.body)
    const { rows } = listed.json<{ rows: { card_no: string }[] }>()
    for (const marker of ["[二进制 · 2 字节]", "a\uFFFDb"]) {
        const ambiguous = rows.filter((row) => row.card_no === marker)
        assert.equal(ambiguous.length, 2)
        assert.ok(ambiguous.every((row) => recordKey(row, "card_no") === undefined))
        const refused = await preview(marker)
        assert.equal(refused.statusCode, 400)
        assert.equal("rows" in refused.json(), false)
    }
    assert.deepEqual((await preview("")).json().rows, [{ card_no: "", nickname: "样例丁" }])
    const found = await preview(key)
    assert.equal(found.statusCode, 200, found.body)
    assert.deepEqual(found.json().rows, [{ card_no: key, nickname: "long key" }])
    assert.equal((await preview(key + "x")).statusCode, 400)
    const filter = { field: "card_no", operator: "eq", value: key }
    assert.equal(workspaceDocumentSchema.safeParse({ ...document, queries: document.queries.map((q) => ({ ...q, filters: [filter] })) }).success, false)
})

test("saved component reads validate the source, then reject concurrent update or removal without rereading the document", async (t) => {
    const { storage, createSource, login, createSqliteFile } = await createFixture(t)
    const datasourceId = await createSource(await login(), "Current", createSqliteFile("open", []))
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const store = new WorkspaceStore(storage)
    const document = workspaceDocumentSchema.parse(documentFor(datasourceId))
    const saved = store.create(document)
    const fullReads = t.mock.method(store, "get")
    for (const change of ["read", "update", "remove"]) {
        const revision = store.revision(saved.id)!
        const result = new SavedQueries(store, {
            getPublic: sources.getPublic.bind(sources), describe: sources.describe.bind(sources),
            execute: async () => {
                if (change === "update") store.update(saved.id, revision, document)
                if (change === "remove") store.remove(saved.id, revision)
                return []
            },
        }).run(saved.id, revision, "table")
        if (change === "read") {
            assert.deepEqual(await result, { rows: [] })
            assert.equal(fullReads.mock.callCount(), 1)
        } else {
            await assert.rejects(result, { reason: "workspace_revision_conflict" })
        }
    }
})

test("interactive workspaces filter, sort, resolve keys and persist independently across sources", async (t) => {
    const { app, createSource, directory, login } = await createFixture(t)
    const cookie = await login()
    const { ordersPath, servicesPath } = createWorkspaceScenarioData(directory)
    const sales = await createSource(cookie, "样例销售", ordersPath)
    const services = await createSource(cookie, "样例服务", servicesPath)
    const document = workspaceDocumentSchema.parse({
        version: 2,
        title: "日常管理",
        queries: [
            {
                id: "orders",
                datasourceId: sales,
                table: "sales_orders",
                fields: ["order_key", "reference_code", "fulfillment_state", "gross_total"],
                identity: "order_key",
                limit: 2,
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT order_key, reference_code, fulfillment_state, gross_total FROM sales_orders WHERE fulfillment_state <> :p0 ORDER BY gross_total ASC",
                parameters: {"p0":"archived"},
            },
            {
                id: "order-detail",
                datasourceId: sales,
                table: "sales_orders",
                fields: ["order_key", "reference_code", "placed_day", "gross_total"], identity: "order_key",
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT order_key, reference_code, placed_day, gross_total FROM sales_orders",
            },
            {
                id: "members",
                datasourceId: services,
                table: "member_cards",
                fields: ["card_no", "nickname", "membership_band"], identity: "card_no",
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT card_no, nickname, membership_band FROM member_cards",
            },
            {
                id: "subscriptions",
                datasourceId: services,
                table: "subscriptions",
                fields: ["subscription_code", "expires_on"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT subscription_code, expires_on FROM subscriptions",
            },
            {
                id: "stock",
                datasourceId: services,
                table: "inventory",
                fields: ["sku_code", "stock_count"],
                operation: { id: "data.query", version: 2 } as const,
                sql: "SELECT sku_code, stock_count FROM inventory",
            },
        ],
        components: [
            {
                id: "orders",
                type: "table",
                title: "订单",
                queryId: "orders",
                controls: [
                    { id: "search", label: "订单号", field: "reference_code", operator: "contains", valueType: "text" },
                    { id: "state", label: "履约状态", field: "fulfillment_state", operator: "eq", valueType: "text" },
                    { id: "total", label: "金额", field: "gross_total", operator: "range", valueType: "number" },
                ],
            },
            {
                id: "order-detail",
                type: "detail",
                title: "订单详情",
                queryId: "order-detail",
                rowFrom: { componentId: "orders", keyField: "order_key" },
            },
            {
                id: "members",
                type: "table",
                title: "会员",
                queryId: "members",
                controls: [{ id: "card", label: "卡号", field: "card_no", operator: "eq", valueType: "text" }],
            },
            {
                id: "member-detail",
                type: "detail",
                title: "会员详情",
                queryId: "members",
                rowFrom: { componentId: "members", keyField: "card_no" },
            },
            {
                id: "subscriptions",
                type: "table",
                title: "订阅",
                queryId: "subscriptions",
                controls: [{ id: "dates", label: "到期时间", field: "expires_on", operator: "range", valueType: "date" }],
            },
            {
                id: "stock",
                type: "table",
                title: "库存",
                queryId: "stock",
                controls: [{ id: "quantity", label: "库存数量", field: "stock_count", operator: "range", valueType: "integer" }],
            },
        ],
    })
    const write = (url: string, payload: object, method: "POST" | "PUT" = "POST") =>
        app.inject({ method, url, headers: { ...WRITE_HEADERS, cookie }, payload })
    const preview = (componentId: string, params?: WorkspaceRuntimeParams) =>
        write("/api/workspaces/preview", { document, componentId, params })
    const orders = (response: Awaited<ReturnType<typeof preview>>) => {
        assert.equal(response.statusCode, 200, response.body)
        return response.json<{ rows: Record<string, unknown>[] }>().rows
    }
    const authorization = await app.inject({
        method: "POST",
        url: "/api/workspaces/preview",
        payload: { document, componentId: "orders" },
        headers: WRITE_HEADERS,
    })
    assert.equal(authorization.statusCode, 401)

    const params = { controls: { search: "SO-002", state: "open", total: { from: "10.50", to: "19.50" } } }
    const filtered = orders(await preview("orders", params))
    assert.deepEqual(filtered.map(({ order_key, reference_code }) => ({ order_key, reference_code })), [
        { order_key: "9007199254740993", reference_code: "SO-002" },
    ])
    assert.deepEqual(
        orders(await preview("orders", { orderBy: { field: "gross_total", direction: "desc" }, offset: 2 })).map(
            (row) => row.reference_code,
        ),
        ["SO-002", "SO-001"],
    )
    assert.deepEqual(orders(await preview("orders", { controls: { state: "archived" } })), [])
    assert.deepEqual(orders(await preview("order-detail", { rowKey: "9007199254740993" })), [
        { order_key: "9007199254740993", reference_code: "SO-002", placed_day: "2026-06-01", gross_total: 10.5 },
    ])
    assert.deepEqual(orders(await preview("order-detail", { rowKey: 200 })), [])
    assert.deepEqual(orders(await preview("members", { controls: { card: "0012" } })).map((row) => row.card_no), ["0012"])
    assert.deepEqual(orders(await preview("member-detail", { rowKey: "012" })).map((row) => row.card_no), ["012"])
    assert.deepEqual(orders(await preview("member-detail", { rowKey: "" })).map((row) => row.card_no), [""])
    assert.deepEqual(
        orders(await preview("subscriptions", { controls: { dates: { from: "2026-06-01", to: "2026-06-02" } } })).map(
            (row) => row.subscription_code,
        ),
        ["SUB-1", "SUB-2"],
    )
    assert.deepEqual(
        orders(await preview("stock", { controls: { quantity: { from: "0", to: "9" } } })).map((row) => row.sku_code),
        ["SKU-0", "SKU-1"],
    )

    const submitted = await write("/api/workspaces", document)
    assert.equal(submitted.statusCode, 201, submitted.body)
    const { id, revision } = submitted.json<{ id: string; revision: number }>()
    const persisted = await app.inject({ url: `/api/workspaces/${id}`, headers: { cookie } })
    assert.equal(persisted.statusCode, 200)
    assert.deepEqual(persisted.json().document, document)
    const run = (componentId: string, params?: WorkspaceRuntimeParams, currentRevision = revision) =>
        write(`/api/workspaces/${id}/query`, { revision: currentRevision, componentId, params })
    assert.deepEqual(orders(await run("orders", params)), filtered)
    assert.equal((await run("orders", undefined, revision + 1)).statusCode, 409)
    assert.equal((await run("orders", { controls: { unknown: "any" } })).statusCode, 400)
    assert.equal((await run("orders", { orderBy: { field: "warehouse_note", direction: "asc" } })).statusCode, 400)
    assert.equal((await run("subscriptions", { controls: { dates: { from: "2026-02-30" } } })).statusCode, 400)
    assert.equal((await run("stock", { controls: { quantity: { from: "10", to: "9" } } })).statusCode, 400)
    assert.equal((await run("order-detail", { rowKey: 9_007_199_254_740_992 })).statusCode, 400)

    const badDetail = document.components.map((component) =>
        component.id === "order-detail" ? { ...component, rowFrom: { componentId: "orders", keyField: "reference_code" } } : component,
    )
    assert.equal((await write(`/api/workspaces/${id}`, { revision, document: { ...document, components: badDetail } }, "PUT")).statusCode, 400)
    assert.equal((await app.inject({ url: `/api/workspaces/${id}`, headers: { cookie } })).json().revision, revision)

    const inactiveFilters = Array.from({ length: 17 }, () => ({ field: "fulfillment_state", operator: "ne", value: "archived" }))
    for (const filters of [
        inactiveFilters,
        [{ field: "reference_code", operator: "contains", value: 42 }],
        [{ field: "gross_total", operator: "gte", value: null }],
    ]) {
        const invalid = { ...document, queries: [{ ...document.queries[0], filters }, ...document.queries.slice(1)] }
        assert.equal((await write("/api/workspaces", invalid)).statusCode, 400, JSON.stringify(filters[0]))
    }

    renameSync(ordersPath, `${ordersPath}.offline`)
    assert.equal((await run("orders")).statusCode, 503)
    assert.deepEqual(orders(await run("members", { controls: { card: "0012" } })).map((row) => row.card_no), ["0012"])
})

test("the current workspace reopens and previews only a bound component", async (t) => {
    const { app, createSource, createSqliteFile, login } = await createFixture(t)
    const cookie = await login()
    const source = await createSource(cookie, "旧数据源", createSqliteFile("legacy", ["旧记录"]))
    const document = documentFor(source)
    const write = (url: string, payload: object) => app.inject({ method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload })
    assert.equal((await write("/api/workspaces", { ...document, version: 1 })).statusCode, 400)
    const saved = await write("/api/workspaces", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const { id, revision } = saved.json<{ id: string; revision: number }>()
    const reopened = await app.inject({ url: `/api/workspaces/${id}`, headers: { cookie } })
    assert.equal(reopened.json().document.version, 2)
    const preview = await write("/api/workspaces/preview", { document, componentId: "table" })
    const current = await write(`/api/workspaces/${id}/query`, { revision, componentId: "table" })
    assert.equal(preview.statusCode, 200, preview.body)
    assert.equal(current.statusCode, 200, current.body)
    assert.deepEqual(preview.json(), current.json())
})
