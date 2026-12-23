// Disposable, loopback-only fixture for browser integration tests; never use in deployment.
import { mock } from "node:test"
import { channel } from "node:diagnostics_channel"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import Database from "better-sqlite3"
import { hash } from "argon2"
import { createApp } from "../server/app.js"
import { createStorage } from "../server/storage.js"
import { fixtureServiceId, seedModelService } from "./fixtures/model-service.js"
import { AiSettingsStore } from "../server/ai/config-store.js"
import { relatedStep } from "./fixtures/related-assistant.js"
import { analyticsStep } from "./fixtures/analytics-assistant.js"
import { orderPeriodModel, seedPeriodOrders } from "./fixtures/order-periods.js"
import { chatToolReply } from "./fixtures/chat-tool-reply.js"
import { seedStoreOrders, storeOrderWorkspace } from "./fixtures/store-orders.js"
import { browserApiResponse, browserApiStep } from "./fixtures/api-browser.js"
import { listenForBrowser } from "./fixtures/browser-port.js"

if (!process.send || !process.env.SHURIVA_BROWSER_FIXTURE_DIR) throw new Error("Run browser fixtures with pnpm test:browser")
// Explicitly isolate the opt-in, including when the developer's shell already enables it.
const transformAI = process.env.SHURIVA_BROWSER_SCENARIO === "transform-ai.browser.js"
if (transformAI || ["transform-components.browser.js", "chart-types.browser.js", "workspace-mode.browser.js"].includes(process.env.SHURIVA_BROWSER_SCENARIO ?? "")) {
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
} else delete process.env.SHURIVA_BROWSER_TRANSFORMS
if (transformAI) process.env.SHURIVA_BROWSER_TRANSFORMS_AI = "1"
else delete process.env.SHURIVA_BROWSER_TRANSFORMS_AI
const dir = resolve(process.env.SHURIVA_BROWSER_FIXTURE_DIR)
// Time rules are resolved on the server. Keep these isolated charts on the same test calendar as their pages.
const scenario = process.env.SHURIVA_BROWSER_SCENARIO
const periodModel = scenario === "order-periods.browser.js" ? orderPeriodModel() : undefined
if (periodModel || scenario === "chart-workflow.browser.js" || scenario === "chart-settings.browser.js" || scenario === "chart-analysis.browser.js") {
    mock.timers.enable({ apis: ["Date"], now: new Date(scenario === "chart-workflow.browser.js" ? "2025-01-09T12:00:00" : "2026-05-03T12:00:00") })
}
const path = join(dir, "records.sqlite")
if (!existsSync(path)) {
    const db = new Database(path)
    db.exec(
        "CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT, status TEXT); INSERT INTO records(name,status) VALUES ('Alpha','new'),('Beta','done'),('Gamma','new')",
    )
    if (process.env.SHURIVA_BROWSER_SCENARIO === "transform-components.browser.js") {
        db.exec(`CREATE TABLE named_rows (
            id INTEGER PRIMARY KEY, name TEXT, "状态 标签" TEXT, "index" INTEGER,
            a INTEGER, b INTEGER, c INTEGER, d INTEGER, e INTEGER, f INTEGER
        );
        INSERT INTO named_rows SELECT id, name, status, id + 100, 1, 2, 3, 4, 5, 6 FROM records`)
    }
    if (process.env.SHURIVA_BROWSER_SCENARIO === "chart-workflow.browser.js") {
        db.exec(`
            CREATE TABLE visits (id INTEGER PRIMARY KEY, member TEXT NOT NULL, visited_at DATETIME NOT NULL, visible INTEGER NOT NULL);
            INSERT INTO visits (member, visited_at, visible) VALUES
                ('member-before', '2024-12-31 23:59:59', 1),
                ('member-repeat', '2025-01-01 00:00:00', 1),
                ('member-repeat', '2025-01-01 00:15:00', 1),
                ('member-repeat', '2025-01-03 12:00:00', 1),
                ('member-hidden', '2025-01-05 09:30:00', 0),
                ('member-repeat', '2025-01-07 23:59:59', 1),
                ('member-after',  '2025-01-08 00:00:00', 1);
        `)
    }
    if (process.env.SHURIVA_BROWSER_SCENARIO === "table-scale.browser.js") {
        const projection = Array.from({ length: 98 }, (_, index) => "id + " + index + " AS field_" + index)
        db.exec(`CREATE TABLE wide (id INTEGER PRIMARY KEY, stamp DATETIME, ${projection.map((_, i) => "field_" + i + " INTEGER").join(", ")});
            INSERT INTO wide
            WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM seq WHERE id < 201)
            SELECT id, printf('2026-01-01 01:02:03.%06d', id) AS stamp, ${projection.join(", ")} FROM seq`)
    }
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
if (process.env.SHURIVA_BROWSER_SCENARIO === "assistant-subview.browser.js") {
    ordersDb.exec("UPDATE orders SET placed_day = '2026-06-09' WHERE id = 10")
}
seedStoreOrders(ordersDb)
if (periodModel) seedPeriodOrders(ordersDb)
ordersDb.close()
const metadataPath = join(dir, "metadata-sample.sqlite")
if (!existsSync(metadataPath)) {
    const db = new Database(metadataPath)
    db.exec(`
        CREATE TABLE customers (tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (tenant_id, customer_id));
        CREATE TABLE orders (id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL, customer_id INTEGER NOT NULL, amount REAL NOT NULL,
            FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, customer_id));
        CREATE VIEW order_summary AS SELECT id, amount FROM orders;
        CREATE VIEW wide_fields AS SELECT ${Array.from({ length: 41 }, (_, i) => "id AS field_" + i).join(", ")} FROM orders;
        INSERT INTO customers VALUES (1, 101, '示例客户');
        INSERT INTO orders VALUES (1, 1, 101, 88.5);
    `)
    db.close()
}
// Payment analytics and cross-table follow-up tests.
const paymentPath = join(dir, "payments.sqlite")
if (!existsSync(paymentPath)) {
    const db = new Database(paymentPath)
    db.exec(`
        CREATE TABLE payments (payment_id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, state TEXT NOT NULL, amount INTEGER, paid_at DATE);
        INSERT INTO payments (user_id, state, amount, paid_at) VALUES
            ('member-only-101', 'PAID', 600, '2026-05-01'), ('member-only-101', 'PAID', 900, '2026-05-02'),
            ('member-only-102', 'FAILED', 9000, '2026-05-01'), ('member-only-103', 'PAID', 500, '2026-05-01'),
            ('member-only-104', 'PAID', 1000, '2026-05-02');
    `)
    if (process.env.SHURIVA_BROWSER_SCENARIO === "workspace-increment.browser.js") {
        db.exec("CREATE VIEW members AS SELECT DISTINCT user_id FROM payments")
    }
    if (scenario === "chart-analysis.browser.js") {
        db.exec(`CREATE TABLE minute_events (id INTEGER PRIMARY KEY, occurred_at DATETIME NOT NULL);
            INSERT INTO minute_events (occurred_at) VALUES
                ('2026-05-03 11:00:01'), ('2026-05-03 11:29:59'),
                ('2026-05-03 11:30:01'), ('2026-05-03 11:30:49'), ('2026-05-03 11:59:59'),
                ('2026-05-03 12:00:00');`)
    }
    if (process.env.SHURIVA_BROWSER_SCENARIO === "card-period.browser.js") {
        db.exec(`UPDATE payments SET paid_at = date('now', 'localtime', CASE payment_id
            WHEN 1 THEN '0 days' WHEN 2 THEN '-1 day' WHEN 3 THEN '0 days'
            WHEN 4 THEN '-6 days' ELSE '-29 days' END)`)
    }
    db.close()
}
// Isolate the relationship toggle from existing fixture databases and user-provided paths.
const relatedPath = join(dir, `related-${randomUUID()}.sqlite`)
const relatedDb = new Database(relatedPath)
relatedDb.exec(`
    CREATE TABLE members (id INTEGER PRIMARY KEY, nickname TEXT NOT NULL);
    CREATE TABLE payments (id INTEGER PRIMARY KEY, member_id INTEGER NOT NULL REFERENCES members(id),
        amount INTEGER NOT NULL, state TEXT NOT NULL, paid_at DATE NOT NULL);
    INSERT INTO members VALUES (1, '小林'), (2, '小林'), (3, '小周');
    INSERT INTO payments VALUES
        (11, 1, 110, 'PAID', '2026-06-01'), (12, 1, 120, 'PAID', '2026-06-02'),
        (13, 1, 130, 'PAID', '2026-06-03'), (14, 1, 999, 'FAILED', '2026-06-04'),
        (21, 2, 210, 'PAID', '2026-06-05');
    ALTER TABLE payments ADD COLUMN referrer_id INTEGER;
    UPDATE payments SET referrer_id = 3 - member_id;
`)
relatedDb.close()
const catalogPath = join(dir, "catalog.sqlite")
if (!existsSync(catalogPath)) {
    const catalog = new Database(catalogPath)
    catalog.transaction(() => {
        for (let i = 0; i < 22; i++) catalog.exec(`CREATE TABLE dataset_${i} (key_col INTEGER PRIMARY KEY)`)
        catalog.exec("CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT, status TEXT)")
    })()
    catalog.close()
}
const storage = createStorage(join(dir, "app"))
if (!storage.db.prepare("SELECT id FROM admin WHERE id = 1").get())
    storage.db.prepare("INSERT INTO admin VALUES (1, ?, ?)").run("admin", await hash("shuriva"))
let generationRequests = 0
let transformCase: "syntax" | "trend" | "entry" | "runtime" | "valid" | "repeat" | "failedRepair" | undefined
const transformSteps: string[] = []
let providerOffline = false
const apiAssistant = process.env.SHURIVA_BROWSER_SCENARIO === "api-assistant.browser.js"
const apiActions = process.env.SHURIVA_BROWSER_SCENARIO === "api-actions.browser.js"
const apiTransfer = process.env.SHURIVA_BROWSER_SCENARIO === "api-transfer.browser.js"
const dispatched: string[] = []
const localApi = apiAssistant || apiActions || apiTransfer || process.env.SHURIVA_BROWSER_SCENARIO === "api-workspace.browser.js"
const provider = createServer((request, response) => {
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
        body += chunk
    })
    request.on("end", () => {
        if (apiTransfer && request.url === "/fixture-api/transfer") {
            const input = JSON.parse(body) as { title?: string }
            const valid = request.method === "POST" && Object.keys(input).length === 1
            dispatched.push(valid && input.title === "Alpha" ? "db" : valid && input.title === "row-only" ? "api" : "unexpected")
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ done: true }))
            return
        }
        if (localApi && request.url?.startsWith("/fixture-api/dispatch")) {
            const graph = request.url === "/fixture-api/dispatch-graphql"
            const valid = request.method === "POST" && (graph ? body.includes("mutation") && body.includes("publish") :
                request.url === "/fixture-api/dispatch" && JSON.parse(body).label === "local-ticket")
            dispatched.push(!valid ? "invalid" : graph ? "mutation" : "rest")
            response.writeHead(!valid ? 400 : graph ? 200 : 202, { "content-type": "application/json" })
                .end(JSON.stringify(graph ? { data: { publish: true } } : { accepted: true }))
            return
        }
        if (localApi && request.url?.startsWith("/fixture-api/")) {
            const result = browserApiResponse(request.url, body)
            response.writeHead(result ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(result ?? {}))
            return
        }
        if (request.headers.authorization !== "Bearer test-only-key") {
            response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Test key rejected" } }))
            return
        }
        let input: { model: string; messages: { content: string }[] }
        try { input = JSON.parse(body) } catch {
            response.writeHead(400).end()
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
            toolCatalog?: { name: string }[]
            targets?: { index: number; table: string; field?: string }[]
            transformTargets?: { title: string; fields: { name: string; ref: string }[] }[]
            inputs?: { name: string }[]
            diagnostic?: string
            recentEdits?: { id: string; change: string }[][]
            focus?: { ownerId: string; part: string }
            invalidPlan?: string
            groups?: { fields: { field: string; ref: string }[] }[]
            instruction: string
            dialogue?: { user?: string; assistant?: string; draft?: boolean }[]
            goal?: string
            sources: { id: string; name: string }[]
            clarification?: string
            targetComponentId?: string
            componentScope?: { targetComponentId: string }
            current?: boolean
            page?: { tool: string; args: unknown }
            selection?: { tableName: string }
            choices?: { label: string }[]
            reuse?: { tool: string; ref: string }
            repair?: unknown
            results: {
                ref: string
                tool: string
                data: { relations?: { id?: string; fromTable: string; toTable: string }[] }
            }[]
        }
        if (context.purpose === "source_descriptions") {
            const descriptions = context.targets?.map(({ index, table, field }) => ({ index, text: "验收说明 " + (field ?? table) }))
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ descriptions }, "fill_descriptions")))
            return
        }
        if (context.purpose === "connection_test") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ ok: true }, "confirm_model_connection")))
            return
        }
        generationRequests++
        if (periodModel) {
            const reply = periodModel.reply(context, body)
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply))
            return
        }
        if (providerOffline) {
            response.writeHead(503).end()
            return
        }
        const step = (action: unknown) => {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply(action, "assistant_step")))
        }
        const call = (tool: string, args: unknown) => {
            // Request the component contract before generating a complex draft.
            // A correction remains limited to its own advertised tools.
            if (tool === "propose_workspace" && context.toolCatalog?.some(t => t.name === "list_workspace_capabilities") &&
                !context.toolCatalog.some(t => t.name === tool) && !context.results.some(r => r.tool === "list_workspace_capabilities")) {
                return step({ kind: "call", tool: "list_workspace_capabilities", args: { category: "component" } })
            }
            return step({ kind: "call", tool, args })
        }
        if (scenario === "assistant-controls.browser.js") {
            const create = "查看订单明细，可以搜索订单号和编号"
            const edit = "再加一个订单状态筛选，保留原来的搜索"
            if (/SO-\d{2}/u.test(input.messages[1]!.content)) throw new Error("Order rows reached the model")
            if (context.purpose === "edit_plan") {
                return call("plan_workspace", { actions: [{ kind: "update", targetId: "list", aspect: "controls" }] })
            }
            const target = { sourceId: context.sources[0]?.id, tableName: "orders" }
            const search = [
                { field: "reference", intent: "search", label: "搜索订单号" },
                { field: "id", intent: "search", label: "搜索编号" },
            ]
            if (context.instruction === edit && !context.results.length) return call("describe_workspace", {})
            if (!context.results.some(item => item.tool === "describe_dataset")) return call("describe_dataset", target)
            if (context.instruction === create) {
                return call("query_dataset", {
                    ...target, mode: "rows", fields: ["id", "reference", "status"], title: "订单明细",
                    orderBy: { field: "id", direction: "asc" }, limit: 20, controls: search,
                })
            }
            if (context.instruction !== edit || !context.dialogue?.some(turn => turn.user === create && turn.draft)) {
                throw new Error("Expected the order search request in the editor")
            }
            return call("propose_workspace", {
                mode: "operations", presentation: "live", candidate: { operations: [{
                    type: "component.update", componentId: "list", changes: {
                        controls: [
                            { field: "reference", operator: "contains", label: "搜索订单号" },
                            { field: "id", operator: "eq", label: "搜索编号" },
                            { field: "status", intent: "filter", label: "订单状态" },
                        ],
                    },
                }] },
            })
        }
        if (apiAssistant) {
            if (/fixture-api|secretCode|row-only|private-value|upstream-private|"api":\{"revision"/.test(input.messages[1]!.content)) {
                response.writeHead(400).end()
                return
            }
            const action = browserApiStep(context)
            return "tool" in action ? call(action.tool, action.args) : step(action)
        }
        if (transformAI) {
            // Keep only operation names. Never copy actual model inputs into test logs.
            if (/Alpha|Beta|Gamma|guest-only-|private-diagnostic|bindingFingerprint/.test(input.messages[1]!.content)) {
                transformSteps.push("unexpected_private_input")
                response.writeHead(400).end()
                return
            }
            if (context.purpose === "edit_plan" && context.instruction.includes("显示脚本")) {
                if (context.instruction.includes("订单趋势")) {
                    const count = context.transformTargets?.find((t) => t.title === "订单趋势")?.fields.find((field) => field.name === "total")
                    if (!count) return call("plan_workspace", { actions: [{ kind: "other" }] })
                    transformSteps.push("plan")
                    transformCase = "trend"
                    return call("plan_transform", { targetRef: count.ref, scope: "value", output: "number" })
                }
                const fields = context.transformTargets?.find((t) => t.title === "验收列表")?.fields
                const target = fields?.find((field) => field.name === "name")
                if (!target) return call("plan_workspace", { actions: [{ kind: "other" }] })
                transformSteps.push("plan")
                transformCase = context.instruction.includes("修复失败") ? "failedRepair"
                    : context.instruction.includes("多个函数") ? "entry"
                    : context.instruction.includes("星号") ? "syntax" : context.instruction.includes("首字") ? "runtime"
                    : context.instruction.includes("末尾") ? "repeat" : "valid"
                return call("plan_transform", { targetRef: target.ref, scope: transformCase === "valid" ? "row" : "value", output: "text" })
            }
            if (context.purpose === "write_transform") {
                const expected = transformCase === "trend" ? ["total"] : transformCase === "valid" ? ["name", "id", "status"] : ["name"]
                if (context.inputs?.length !== expected.length || context.inputs.some((input, i) => "slot" in input || input.name !== expected[i])) {
                    transformSteps.push("unexpected_projection")
                    response.writeHead(400).end()
                    return
                }
                transformSteps.push(context.diagnostic ?? "write")
                if (transformCase === "trend") {
                    return call("write_transform", { source: "function 增加(input){return input + 1}" })
                }
                if (transformCase === "valid") {
                    return call("write_transform", { source: "function(row) { return 'guest-only-' + row.name.length + '-' + row.id + '-' + row.status }" })
                }
                if (transformCase === "failedRepair" && context.diagnostic) {
                    response.writeHead(503).end()
                    return
                }
                if (transformCase === "repeat" || transformCase === "failedRepair" || (transformCase === "syntax" && !context.diagnostic)) {
                    return call("write_transform", { source: "function transform(v) { /* guest-only-broken */" })
                }
                if (transformCase === "entry" && !context.diagnostic) {
                    return call("write_transform", { source: "const a = v => v, b = v => v" })
                }
                if (transformCase === "runtime") {
                    return call("write_transform", { source: "function transform(v) { throw Error('private-diagnostic') }" })
                }
                return call("write_transform", {
                    source: transformCase === "syntax" ? "v => '*'.repeat(v.length)"
                        : "function(v) { return 'guest-only-' + v.length }",
                })
            }
            if (context.purpose === "edit_plan" && context.instruction === "把验收列表改名为调整后列表") {
                transformSteps.push("rename")
                return call("plan_workspace", { actions: [{ kind: "rename", targetId: "list", title: "调整后列表" }] })
            }
        }
        if (context.purpose === "subview_labels") {
            const names: Record<string, string> = { id: "编号", reference: "单号", status: "状态", placed_day: "日期" }
            return call("name_fields", { labels: context.groups?.flatMap(({ fields }) =>
                fields.map(({ field, ref }) => ({ ref, label: names[field] }))) })
        }
        if (context.purpose === "statistic_labels") {
            const names: Record<string, string> = {
                paid_at: "支付时间", paid_day: "支付日期", amount: "金额", daily_total: "每日金额",
                user_id: "用户编号", times: "笔数", total: "总金额", state: "状态",
            }
            return call("name_fields", { labels: context.groups?.flatMap(({ fields }) =>
                fields.map(({ field, ref }) => ({ ref, label: names[field] }))) })
        }
        if (context.purpose === "edit_plan") {
            const plan = (...actions: object[]) => call("plan_workspace", { actions })
            if (context.componentScope && context.instruction === "改名为指定明细") {
                return plan({ kind: "rename", targetId: context.componentScope.targetComponentId, title: "指定明细" })
            }
            const detail = { kind: "subview", targetId: "daysChart" }
            if (context.instruction === "点击每日订单查看抽屉列表") {
                return plan({ ...detail, fields: ["id", "reference", "status", "placed_day"] })
            }
            if (context.focus?.ownerId === detail.targetId && context.focus.part === "subview") {
                if (context.instruction === "里面的列表数据字段要用中文显示") {
                    if (context.invalidPlan !== "subview_scope") return plan({ kind: "labelFields", scope: "charts", language: "zh" })
                    return plan({ ...detail, language: "zh" })
                }
                if (context.instruction === "把单号放第一列") {
                    return plan({ ...detail, columns: [{ field: "reference", order: 0, width: 210 }] })
                }
                if (context.instruction === "改页面原列表的名称") {
                    return call("plan_workspace", { leaveSubview: true, actions: [{ kind: "rename", targetId: "mainList", title: "修改前确认" }] })
                }
            }
            switch (context.instruction) {
                case "只把折线图的标题换成「每日变化」，保留柱状图":
                    return plan({ kind: "rename", targetId: "trend", title: "每日变化" })
                case "刚才那张图太宽了，给它半行就可以了":
                    return plan({ kind: "resize", targetId: context.recentEdits?.[0]?.[0]?.id, width: "half" })
                case "累计充值金额这张指标卡按原值显示成数字，保留两位小数，不做单位换算":
                    return plan({ kind: "formatField", targetId: "amount", role: "value", display: { format: "number", precision: 2 } })
                case "把每日变化放在最上面，再把它改为整行宽":
                    return plan({ kind: "place", targetId: "trend", position: "start" },
                        { kind: "resize", targetId: "trend", width: "full" })
                case "每日变化保持在最前面，还是整行宽":
                    return plan({ kind: "place", targetId: "trend", position: "start" },
                        { kind: "resize", targetId: "trend", width: "full" })
                case "把每日变化换成饼图":
                    return plan({ kind: "unsupported", reason: "暂不支持饼图。" })
            }
            if (context.instruction === "统计里面的字段使用中文") {
                return call("plan_workspace", { actions: [{ kind: "labelFields", scope: "statistics", language: "zh" }] })
            }
            if (context.instruction === "同一个趋势再放个柱状图") {
                return call("plan_workspace", { actions: [{ kind: "addView", targetId: "trend", chartType: "bar" }] })
            }
            if (context.instruction === "把每日充值金额改为柱状图") {
                return call("plan_workspace", { actions: [{ kind: "changeView", targetId: "trend", chartType: "bar" }] })
            }
            switch (context.instruction) {
                case "再加一个每日充值金额趋势图": return plan({ kind: "add", outputs: ["line"] })
                case "用中文标题、状态标签和日期":
                case "单号改名": return plan({ kind: "update", targetId: "list", aspect: "columns" })
                case "按最新关系重新绑定到推荐人": return plan({ kind: "update", targetId: "payments", aspect: "binding" })
                case "只看累计充值超过 1000 元的人": return plan({ kind: "update", targetId: "people", aspect: "query", queryChanges: { having: true } })
                case "修改工作台标题":
                case "修改标题": return plan({ kind: "workspace", aspect: "title" })
                case "增加图表": return plan({ kind: "add", outputs: ["bar"] })
                default: return plan({ kind: "other" })
            }
        }
        const propose = (candidate: unknown, mode = context.current ? "replace" : "create") =>
            call("propose_workspace", { mode, candidate })
        const latest = context.results.at(-1)
        if (context.instruction === "统计去重人数，给我两种口径") {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "可以只看已支付订单，也可以按全部订单去重。", refs: [] }] })
        }
        if (context.instruction === "核对本页统计口径") {
            const remembered = context.dialogue?.some(t => t.user === "统计去重人数，给我两种口径" &&
                t.assistant?.includes("按全部订单去重")) && context.dialogue.some(t => t.user === "第二种，创建记录工作台" && t.draft)
            return step({ kind: "finish", blocks: [{ kind: "text", text: remembered ? "全部订单，人数去重。" : "没有先前的统计口径。", refs: [] }] })
        }
        // Scripted turns for the isolated browser scenarios only.
        const related = relatedStep(context)
        if (related) return step(related)
        const analytics = analyticsStep(context)
        if (analytics) return step(analytics)
        if (context.instruction === "做一张订单表") {
            return step({ kind: "finish", blocks: [{
                kind: "question", text: "按哪一天筛选？", options: [{ label: "付款日" }, { label: "下单日" }],
            }] })
        }
        if (context.instruction === "付款日") {
            return step({ kind: "finish", blocks: [{ kind: "question", text: "需要多长时间范围？", options: [] }] })
        }
        if (context.instruction === "最近一周" && context.clarification === "付款日") {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "已收到日期范围。", refs: [] }] })
        }
        if (context.instruction === "打开订单流水明细") {
            const target = { sourceId: context.sources[0]?.id, tableName: "orders" }
            if (!latest) return call("describe_dataset", target)
            return call("query_dataset", { ...target, mode: "rows", fields: ["reference", "status", "placed_day"], title: "流水明细" })
        }
        if (context.instruction === "用中文标题、状态标签和日期" || context.instruction === "单号改名") {
            if (latest?.tool === "propose_workspace") throw new Error("Live edit should be delivered directly")
            if (!latest || !context.reuse) return call("describe_workspace", {})
            const columns = context.instruction === "单号改名" ? [{ field: "reference", label: "订单编号" }] : [
                { field: "reference", label: "单号" },
                { field: "status", label: "订单状态", format: "badge" },
                { field: "placed_day", label: "下单日期", format: "date" },
            ]
            return call("propose_workspace", {
                mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "table.columns", componentId: "list", columns }] },
            })
        }
        if (context.instruction === "查找未命中的记录列表") {
            if (!context.selection) return call("list_datasets", { search: "未命中的业务术语" })
            if (!latest) return call("describe_dataset", context.selection)
            return call("query_dataset", { ...context.selection, mode: "rows", fields: ["id"], title: "已确认的记录列表" })
        }
        if (context.instruction === "重复读取记录结构") {
            return call("describe_dataset", { sourceId: context.sources[0]?.id, tableName: "records" })
        }
        if (context.instruction === "用半页展示记录明细") {
            if (!latest) return call("describe_dataset", { tableName: "records" })
            if (body.includes("repair_workspace")) {
                if (!body.includes("components.0.layout.width") || body.includes("private-invalid-width")) {
                    throw new Error("Unexpected correction disclosure")
                }
                return call("repair_workspace", { fix1: "half" })
            }
            return propose({
                version: 2, queries: [{ table: "records", fields: ["name"] }],
                components: [{ type: "table", title: "记录明细", layout: { width: "private-invalid-width" } }],
            })
        }
        if (context.instruction === "尝试补齐记录标题" || context.instruction === "连续缺少记录标题") {
            const datasourceId = context.sources[0]?.id
            if (context.toolCatalog?.length === 1 && context.toolCatalog[0]?.name === "replan") return call("replan", {})
            const marker = "fixture-rejected-candidate-never-replay"
            const mismatch = () => step({ kind: "finish", blocks: [{ kind: "text", text: "修正协议不符合预期。", refs: [] }] })
            if (body.includes(marker)) return mismatch()
            if (latest?.tool === "propose_workspace") {
                if (latest.ref !== "r4") return mismatch()
                return step({ kind: "finish", blocks: [{ kind: "draft", ref: latest.ref }] })
            }
            if (!latest && !context.repair) return call("describe_dataset", { sourceId: datasourceId, tableName: "records" })
            const candidate = {
                version: 2, title: "",
                queries: [{ id: "records", datasourceId, table: "records", fields: ["id", "name"], limit: 3 }],
                components: [{ id: "list", title: "记录明细", type: "table", queryId: "records" }],
            }
            if (!context.repair) return propose({ ...candidate, description: marker })
            const expected = { mode: "create", issues: [{ code: "invalid_document", path: ["title"] }] }
            if (!isDeepStrictEqual(context.repair, expected)) return mismatch()
            return propose(context.instruction === "尝试补齐记录标题"
                ? { ...candidate, title: "已修正的记录工作台" }
                : { ...candidate, description: marker + "-second" })
        }
        if (context.instruction === "请我选择" || context.instruction === "按付款日选表") {
            if (!latest) return call("list_datasets", {})
            return step({ kind: "finish", blocks: [{
                kind: "question", text: "哪份资料？",
                options: [{ label: "第一份", ref: latest.ref + ":0" }, { label: "第二份", ref: latest.ref + ":1" }],
            }] })
        }
        if (context.instruction === "第二个") {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "已收到待核对的顺序。", refs: [] }] })
        }
        if (context.instruction.startsWith("验收目录 · ") && context.selection) {
            return step({ kind: "finish", blocks: [{ kind: "question", text: "要怎么整理？", options: [] }] })
        }
        if (context.instruction === "列出可选条件" && context.selection) {
            return step({ kind: "finish", blocks: [{
                kind: "question", text: "要按什么排序？", options: [{ label: "按编号" }, { label: "按名称" }],
            }] })
        }
        if (context.instruction === "按字段编号" && context.selection && context.choices?.length === 2) {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "已收到选定对象。", refs: [] }] })
        }
        if (context.instruction === "确认当前表" && context.selection) {
            if (!latest) return call("list_datasets", {})
            return step({ kind: "finish", blocks: [{
                kind: "question", text: "是否继续？", options: [{ label: "当前表", ref: latest.ref + ":0" }],
            }] })
        }
        if (context.instruction === "查看选定表的字段" && context.selection) {
            if (!latest) return call("describe_dataset", context.selection)
            return step({ kind: "finish", blocks: [{ kind: "evidence", ref: latest.ref }] })
        }
        if (context.instruction === "再看下一页" && context.page) {
            if (!latest) return call(context.page.tool, context.page.args)
            return step({ kind: "finish", blocks: [{ kind: "evidence", ref: latest.ref }] })
        }
        if (context.instruction === "列出这些表" && context.sources.length) {
            if (!latest) return call("list_datasets", {})
            return step({ kind: "finish", blocks: [{ kind: "evidence", ref: latest.ref }] })
        }
        if (context.instruction === "介绍当前工作台") {
            if (!latest) return call("describe_workspace", {})
            return step({ kind: "finish", blocks: [{ kind: "text", text: "这是记录查询工作台。", refs: [latest.ref] }] })
        }
        if (context.instruction === "说明两库字段并分别展示记录和客户" || context.instruction === "另外创建客户目录") {
            const separate = context.instruction === "另外创建客户目录"
            const requests = [
                { source: "验收测试库", id: "records", title: "记录", fields: ["id", "name"] },
                { source: "客户资料库", id: "customers", title: "客户", fields: ["customer_id", "name"] },
            ].slice(separate ? 1 : 0)
            const described = context.results.filter((result) => result.tool === "describe_dataset")
            if (latest?.tool === "propose_workspace") {
                return step({ kind: "finish", blocks: [
                    { kind: "text", text: separate ? "单独展示客户。" : "两张表都有 name 字段，分别展示。", refs: described.map((item) => item.ref) },
                    { kind: "draft", ref: latest.ref },
                ] })
            }
            const queries = requests.map(({ id, source, fields }) => ({
                id, fields, table: id, datasourceId: context.sources.find(({ name }) => name === source)?.id, limit: 3,
            }))
            const next = queries[described.length]
            if (next) return call("describe_dataset", { sourceId: next.datasourceId, tableName: next.table })
            return propose({
                version: 2, title: separate ? "客户目录" : "记录和客户", queries,
                components: requests.map(({ id, title }) => ({ id, title, type: "table", queryId: id })),
            }, "create")
        }
        if (latest?.tool === "propose_workspace") {
            step({ kind: "finish", blocks: [{ kind: "draft", ref: latest.ref }] })
            return
        }
        if (context.current && !latest) {
            call("describe_workspace", {})
            return
        }
        if (context.current && context.instruction.includes("标题") && !context.targetComponentId) {
            const operations = [{ type: "workspace.rename", title: "已修改的记录" }]
            propose({ operations }, "operations")
            return
        }
        if (context.targetComponentId) {
            const threshold = /超过\s*(\d+)/u.exec(context.instruction)?.[1]
            const edit = {
                ...(threshold && { display: { type: "threshold-alert", props: { threshold: Number(threshold) } } }),
                ...(context.instruction.includes("待付款") && { filters: [{ field: "status", operator: "eq", value: "待付款" }] }),
            }
            propose(edit, "count")
            return
        }
        const datasourceId = context.sources[0]?.id
        if (!datasourceId) {
            step({ kind: "finish", blocks: [{ kind: "question", text: "请选择要分析的数据源。", options: [] }] })
            return
        }
        const fileOrder = context.instruction.includes("文件订单")
        const tables = fileOrder ? ["订单", "客户"]
            : context.instruction.includes("门店订单") ? ["store_orders"]
            : context.instruction.includes("订单") && /告警|阈值/.test(context.instruction) ? ["orders"]
            : ["records"]
        const described = context.results.filter((result) => result.tool === "describe_dataset")
        if (described.length < tables.length) {
            call("describe_dataset", { sourceId: datasourceId, tableName: tables[described.length] })
            return
        }
        if (context.current && context.instruction === "增加图表") {
            propose({ operations: [
                { type: "query.add", query: {
                    id: "status_totals", datasourceId, table: "records", fields: ["status", "total"], limit: 20,
                    groupBy: ["status"], aggregates: [{ fn: "count", field: "id", as: "total" }],
                    orderBy: { field: "status", direction: "asc" },
                } },
                { type: "component.add", component: {
                    id: "chart", type: "chart", chartType: "bar", title: "各状态记录数",
                    queryId: "status_totals", xField: "status", yField: "total",
                } },
            ] }, "operations")
            return
        }
        if (context.instruction.includes("文件订单")) {
            const relation = described[0]?.data.relations?.find((item) => item.fromTable === "订单" && item.toTable === "客户")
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
            propose(document)
            return
        }
        if (context.instruction.includes("门店订单")) {
            call("propose_workspace", { mode: "create", candidate: storeOrderWorkspace(datasourceId),
            })
            return
        }
        if (context.instruction.includes("订单") && /告警|阈值/.test(context.instruction)) {
            const pageFilters = [
                { id: "status", label: "订单状态", field: "status", operator: "eq", valueType: "text", defaultValue: "open" },
                { id: "day", label: "下单日期", field: "placed_day", operator: "range", valueType: "date" },
            ]
            const document = {
                version: 2,
                title: "订单统计工作台",
                queries: [{
                    id: "orders", datasourceId, table: "orders", fields: ["id", "reference", "status", "placed_day"],
                    orderBy: { field: "id", direction: "asc" }, limit: 5,
                    filters: [{ field: "visible", operator: "eq", value: 1 }],
                }],
                components: [
                    { type: "count", id: "total", title: "订单总数", queryId: "orders", pageFilters },
                    {
                        type: "count", id: "alert", title: "订单量告警", queryId: "orders", pageFilters,
                        display: { type: "threshold-alert", props: { threshold: 10 } },
                    },
                    {
                        type: "table", id: "orders-list", title: "订单列表", queryId: "orders", pageFilters,
                        controls: [
                            { id: "reference", label: "订单号", field: "reference", operator: "contains", valueType: "text" },
                        ],
                    },
                    {
                        type: "detail", id: "order-details", title: "订单详情", queryId: "orders",
                        rowFrom: { componentId: "orders-list", keyField: "id" },
                    },
                ],
            }
            propose(document)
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
            propose(document)
            return
        }
        const components: unknown[] = [{
            id: "table", type: "table", title: "记录列表", queryId: "records",
            controls: [{ id: "id", label: "搜索内容", field: "id", operator: "eq", valueType: "integer" }],
        }]
        const document = {
            version: 2,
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
        propose(document)
    })
})
await listenForBrowser(options => once(provider.listen(options), "listening"))
const address = provider.address()
if (!address || typeof address === "string") throw new Error("Provider failed to listen")
if (!storage.db.prepare("SELECT id FROM datasources WHERE name = ?").get("验收测试库"))
    storage.db
        .prepare("INSERT INTO datasources(id, name, engine, encrypted_config, created_at) VALUES (?, ?, 'sqlite', ?, ?)")
        .run(randomUUID(), "验收测试库", storage.seal({ path }), new Date().toISOString())
const configuredAi = new AiSettingsStore(storage).read().profiles[fixtureServiceId]
if (
    !configuredAi ||
    (configuredAi.provider === "custom" && configuredAi.defaultModel === "test-model" && configuredAi.apiKey === "test-only-key")
) {
    seedModelService(storage, {
        provider: periodModel ? "deepseek" : "custom",
        revision: configuredAi?.revision ?? 0,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        model: "test-model",
        apiKey: "test-only-key",
    })
}
// Observe outbound requests without recording their URLs, payloads or credentials.
let unexpectedRequests = 0
const expectedOrigin = `http://127.0.0.1:${address.port}`
if (localApi) process.env.SHURIVA_API_ALLOWED_ORIGINS = expectedOrigin
const expectedPath = (path: string) => path === "/v1/chat/completions" || localApi && path.startsWith("/fixture-api/")
channel("undici:request:create").subscribe((message) => {
    const { request } = message as { request: { origin: string; path: string } }
    if (request.origin !== expectedOrigin || !expectedPath(request.path)) unexpectedRequests++
})
channel("http.client.request.start").subscribe((message) => {
    const { request } = message as { request: { host: string; path: string } }
    if (request.host !== "127.0.0.1" || !expectedPath(request.path)) unexpectedRequests++
})
const app = await createApp(storage, { serveStatic: true })
app.post("/test-related/model-off", async () => {
    providerOffline = true
    return { ok: true }
})
// Only this disposable database can be changed. Endpoints are absent from the production app.
for (const operation of ["revoke", "restore"]) {
    app.post("/test-related/" + operation, async () => {
        const db = new Database(relatedPath)
        try {
            db.transaction(() => {
                if (operation === "revoke") {
                    db.exec("ALTER TABLE payments RENAME TO paused; CREATE TABLE payments AS SELECT * FROM paused")
                } else {
                    db.exec("DROP TABLE payments; ALTER TABLE paused RENAME TO payments")
                }
            })()
            return { ok: true }
        } finally {
            db.close()
        }
    })
}
app.get("/test-info", async () => ({ path, metadataPath, catalogPath, paymentPath, relatedPath, unexpectedRequests,
    ...(periodModel && { requestBytes: periodModel.requestBytes }),
    ...(localApi && { dispatched }),
    provider: `http://127.0.0.1:${address.port}/v1`, generationRequests, ...(transformAI && { transformSteps }) }))
const url = await listenForBrowser(options => app.listen(options))
process.send({ origin: url })
const close = async () => {
    await app.close()
    storage.close()
    provider.close()
}
process.once("SIGINT", () => void close().then(() => process.exit(0)))
process.once("SIGTERM", () => void close().then(() => process.exit(0)))
