// Disposable, loopback-only fixture for browser integration tests; never use in deployment.
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { hash } from "argon2"
import { createApp } from "../server/app.js"
import { createStorage } from "../server/storage.js"
import { AiSettingsStore, saveAiConfig } from "../server/ai/config-store.js"
import { chatToolReply } from "./fixtures/chat-tool-reply.js"
import { seedStoreOrders, storeOrderWorkspace } from "./fixtures/store-orders.js"

const dir = process.env.SHURIVA_BROWSER_FIXTURE_DIR
    ? resolve(process.env.SHURIVA_BROWSER_FIXTURE_DIR)
    : mkdtempSync(join(tmpdir(), "shuriva-browser-test-"))
const path = join(dir, "records.sqlite")
if (!existsSync(path)) {
    const db = new Database(path)
    db.exec(
        "CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT, status TEXT); INSERT INTO records(name,status) VALUES ('Alpha','new'),('Beta','done'),('Gamma','new')",
    )
    db.close()
}
// Older reusable fixtures may already have a records database without the order example.
const ordersDb = new Database(path)
if (!ordersDb.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'orders'").get()) {
    ordersDb.transaction(() => {
        ordersDb.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, reference TEXT, status TEXT, placed_day DATE, visible INTEGER)")
        const insertOrder = ordersDb.prepare("INSERT INTO orders VALUES (?, ?, ?, ?, ?)")
        for (let id = 1; id <= 13; id++) {
            insertOrder.run(id, `SO-${String(id).padStart(2, "0")}`, id <= 10 ? "open" : "paid",
                id === 10 ? "2026-06-02" : "2026-06-01", id === 13 ? 0 : 1)
        }
    })()
}
seedStoreOrders(ordersDb)
ordersDb.close()
const metadataPath = join(dir, "metadata-sample.sqlite")
if (!existsSync(metadataPath)) {
    const db = new Database(metadataPath)
    db.exec(`
        CREATE TABLE customers (tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (tenant_id, customer_id));
        CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, amount REAL NOT NULL,
            FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, customer_id));
        CREATE VIEW order_summary AS SELECT id, amount FROM orders;
        INSERT INTO customers VALUES (1, 101, '示例客户');
        INSERT INTO orders VALUES (1, 1, 101, 88.5);
    `)
    db.close()
}
const storage = createStorage(join(dir, "app"))
if (!storage.db.prepare("SELECT id FROM admin WHERE id = 1").get())
    storage.db.prepare("INSERT INTO admin VALUES (1, ?, ?)").run("admin", await hash("shuriva"))
let generationRequests = 0
const provider = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk: Buffer) => {
        body += chunk.toString()
    })
    request.on("end", () => {
        const input = JSON.parse(body) as { model: string; messages: { content: string }[] }
        if (request.headers.authorization !== "Bearer test-only-key") {
            response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Test key rejected" } }))
            return
        }
        if (request.url !== "/v1/chat/completions" || !["test-model", "test-alt-model"].includes(input.model)) {
            response
                .writeHead(404, { "content-type": "application/json" })
                .end(JSON.stringify({ error: { message: "Test model not found" } }))
            return
        }
        const context = JSON.parse(input.messages[1]!.content) as {
            purpose?: string
            instruction: string
            sources: { id: string; relations?: { id?: string; fromTable: string; toTable: string }[] }[]
            targetComponentId?: string
        }
        if (context.purpose === "connection_test") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ ok: true }, "confirm_model_connection")))
            return
        }
        generationRequests++
        if (context.targetComponentId) {
            const threshold = /超过\s*(\d+)/u.exec(context.instruction)?.[1]
            const edit = {
                ...(threshold && { display: { type: "threshold-alert", props: { threshold: Number(threshold) } } }),
                ...(context.instruction.includes("待付款") && { filters: [{ field: "status", operator: "eq", value: "待付款" }] }),
            }
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(chatToolReply(edit, "submit_count_edit")))
            return
        }
        const datasourceId = context.sources[0]!.id
        if (context.instruction.includes("文件订单")) {
            const relation = context.sources[0]?.relations?.find((item) => item.fromTable === "订单" && item.toTable === "客户")
            const document = {
                version: 2,
                title: "文件订单工作台",
                queries: [{
                    id: "orders", datasourceId, table: "订单", fields: ["订单号", "金额", "客户名称"],
                    lookup: { relationId: relation?.id, fields: [{ field: "姓名", as: "客户名称" }] },
                    limit: 20,
                }],
                components: [
                    { id: "orders", type: "table", title: "订单明细", queryId: "orders" },
                    { id: "count", type: "count", title: "订单总数", queryId: "orders" },
                ],
            }
            response.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify(chatToolReply(document, "submit_workspace_draft")),
            )
            return
        }
        if (context.instruction.includes("门店订单")) {
            response.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify(chatToolReply(storeOrderWorkspace(datasourceId), "submit_workspace_draft")),
            )
            return
        }
        if (context.instruction.includes("订单") && /告警|阈值/.test(context.instruction)) {
            const filtersFrom = { tableId: "orders-list", controlIds: ["status", "day"] }
            const document = {
                version: 2,
                title: "订单统计工作台",
                queries: [{
                    id: "orders", datasourceId, table: "orders", fields: ["id", "reference", "status", "placed_day"],
                    orderBy: { field: "id", direction: "asc" }, limit: 5,
                    filters: [{ field: "visible", operator: "eq", value: 1 }],
                }],
                components: [
                    { type: "count", id: "total", title: "订单总数", queryId: "orders", filtersFrom },
                    {
                        type: "count", id: "alert", title: "订单量告警", queryId: "orders", filtersFrom,
                        display: { type: "threshold-alert", props: { threshold: 10 } },
                    },
                    {
                        type: "table", id: "orders-list", title: "订单列表", queryId: "orders",
                        controls: [
                            { id: "status", label: "订单状态", field: "status", operator: "eq", valueType: "text", defaultValue: "open" },
                            { id: "day", label: "下单日期", field: "placed_day", operator: "range", valueType: "date" },
                            { id: "reference", label: "订单号", field: "reference", operator: "contains", valueType: "text" },
                        ],
                    },
                    {
                        type: "detail", id: "order-details", title: "订单详情", queryId: "orders",
                        rowFrom: { componentId: "orders-list", keyField: "id" },
                    },
                ],
            }
            response.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify(chatToolReply(document, "submit_workspace_draft")),
            )
            return
        }
        if (context.instruction.includes("筛选") && context.instruction.includes("详情")) {
            const document = {
                version: 2,
                title: "可交互记录工作台",
                queries: [{
                    id: "records",
                    datasourceId,
                    table: "records",
                    fields: ["id", "name", "status"],
                    orderBy: { field: "id", direction: "asc" },
                    limit: 2,
                }],
                components: [
                    {
                        id: "records-list",
                        type: "table",
                        title: "记录列表",
                        queryId: "records",
                        controls: [
                            { id: "name", label: "名称", field: "name", operator: "contains", valueType: "text" },
                            { id: "status", label: "状态", field: "status", operator: "eq", valueType: "text" },
                        ],
                    },
                    {
                        id: "record-details",
                        type: "detail",
                        title: "记录详情",
                        queryId: "records",
                        rowFrom: { componentId: "records-list", keyField: "id" },
                    },
                ],
            }
            response.writeHead(200, { "content-type": "application/json" }).end(
                JSON.stringify(chatToolReply(document, "submit_workspace_draft")),
            )
            return
        }
        const components: (
            | { id: string; type: "table"; title: string; queryId: string }
            | { id: string; type: "placeholder"; title: string; description: string }
        )[] = [{ id: "table", type: "table", title: "记录列表", queryId: "records" }]
        if (context.instruction.includes("图表"))
            components.push({ id: "chart", type: "placeholder", title: "趋势图", description: "图表功能待接入" })
        const document = {
            version: 1,
            title: context.instruction.includes("修改") ? "已修改的记录" : "记录工作台",
            description: "测试数据",
            queries: [
                {
                    id: "records",
                    datasourceId,
                    table: "records",
                    fields: ["id", "name", "status"],
                    filters: [],
                    limit: 2,
                },
            ],
            components,
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(chatToolReply(document, "submit_workspace_draft")))
    })
})
await new Promise<void>((resolveListen) => provider.listen(0, "127.0.0.1", resolveListen))
const address = provider.address()
if (!address || typeof address === "string") throw new Error("Provider failed to listen")
if (!storage.db.prepare("SELECT id FROM datasources WHERE name = ?").get("验收测试库"))
    storage.db
        .prepare("INSERT INTO datasources(id, name, engine, encrypted_config, created_at) VALUES (?, ?, 'sqlite', ?, ?)")
        .run(randomUUID(), "验收测试库", storage.seal({ path }), new Date().toISOString())
const configuredAi = new AiSettingsStore(storage).read().profiles.custom
if (
    !configuredAi ||
    (configuredAi.provider === "custom" && configuredAi.defaultModel === "test-model" && configuredAi.apiKey === "test-only-key")
) {
    saveAiConfig(storage, {
        provider: "custom",
        revision: configuredAi?.revision ?? 0,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        model: "test-model",
        apiKey: "test-only-key",
    })
}
const app = await createApp(storage, { serveStatic: true })
app.get("/test-info", async () => ({ path, metadataPath, provider: `http://127.0.0.1:${address.port}/v1`, generationRequests }))
const port = Number(process.env.SHURIVA_BROWSER_FIXTURE_PORT || 4318)
const url = await app.listen({ host: "127.0.0.1", port })
console.log(`Shuriva 本地试用：${url}`)
process.send?.({ origin: url })
const close = async () => {
    await app.close()
    storage.close()
    provider.close()
}
process.once("SIGINT", () => void close().then(() => process.exit(0)))
process.once("SIGTERM", () => void close().then(() => process.exit(0)))
