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
import { MetadataStore } from "../server/datasources/metadata-store.js"
import { emptyDatasourcePreferences } from "../shared/datasource-metadata.js"
import { testAccess } from "./fixtures/native-query.js"
import { createApp } from "../server/app.js"
import { createStorage } from "../server/storage.js"
import { fixtureServiceId, seedModelService } from "./fixtures/model-service.js"
import { AiSettingsStore } from "../server/ai/config-store.js"
import { relatedStep } from "./fixtures/related-assistant.js"
import { browserReply } from "./fixtures/browser-replies.js"
import { followupStep } from "./fixtures/followup-assistant.js"
import { analyticsStep } from "./fixtures/analytics-assistant.js"
import { orderPeriodModel, seedPeriodOrders } from "./fixtures/order-periods.js"
import { chatToolReply } from "./fixtures/chat-tool-reply.js"
import { seedStoreOrders, storeOrderWorkspace } from "./fixtures/store-orders.js"
import { browserApiResponse, browserApiStep } from "./fixtures/api-browser.js"
import { listenForBrowser } from "./fixtures/browser-port.js"
import { proposals } from "./fixtures/transform-proposals.js"

if (!process.send || !process.env.SHURIVA_BROWSER_FIXTURE_DIR) throw new Error("Run browser fixtures with pnpm test:browser")
// Isolate local browser feature flags from the invoking shell.
const scenario = process.env.SHURIVA_BROWSER_SCENARIO
const transformAI = scenario === "transform-ai.browser.js" || scenario === "transform-batch.browser.js"
const transformTables = ["transform-components", "transform-bindings", "transform-fields", "transform-views"]
    .some(name => scenario === name + ".browser.js")
const transformReplies = transformTables || scenario === "chart-types.browser.js" || scenario === "api-transforms.browser.js"
process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
process.env.SHURIVA_BROWSER_TRANSFORMS_AI = "1"
const dir = resolve(process.env.SHURIVA_BROWSER_FIXTURE_DIR)
// Time rules are resolved on the server. Keep these isolated charts on the same test calendar as their pages.
const reply = browserReply(scenario)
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
    if (transformTables) {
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
if (scenario === "field-inspection.browser.js") {
    ordersDb.exec("UPDATE orders SET status = CASE WHEN status = 'open' THEN 'pending' ELSE 'fulfilled' END")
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
const displayCases = new Map([
    ["累计充值金额这张指标卡按原值显示成数字，保留两位小数，不做单位换算",
        { title: "累计充值金额", field: "total", source: "v => Number(v).toFixed(2)" }],
    ["在记录表中用绿色徽标展示状态", { title: "记录表", field: "status", source: "v => ({text: '<b>' + v + '</b>', presentation: 'badge', tone: 'green', icon: 'check'})" }],
    ["记录表状态只保留文字", { title: "记录表", field: "status", source: "v => '状态-' + v" }],
    ["会员续费里联系方式按要求匿名", { title: "会员续费", field: "contact", source: "v => '已替换'" }],
    ["会员续费中为状态显示徽标", { title: "会员续费", field: "state", source: "v => v === 'renew' ? {text:'即将到期',tone:'orange',presentation:'badge'} : v" }],
    ["处理记录的阶段显示中文", { title: "处理记录", field: "phase", source: "v => v === 'new' ? '待处理' : '已完成'" }],
    ["复核记录的阶段显示中文", { title: "复核记录", field: "stage", source: "v => v === 'new' ? '待复核' : '已完成'" }],
])
let displayCase: { title: string; field: string; source: string } | undefined
let transformCase: "syntax" | "trend" | "entry" | "runtime" | "valid" | "repeat" | "failedRepair" | "batch" | undefined
const transformSteps: string[] = []
let tableProposal: typeof proposals[keyof typeof proposals] | undefined
let providerOffline = false
const apiAssistant = process.env.SHURIVA_BROWSER_SCENARIO === "api-assistant.browser.js"
const apiActions = process.env.SHURIVA_BROWSER_SCENARIO === "api-actions.browser.js"
const apiTransfer = process.env.SHURIVA_BROWSER_SCENARIO === "api-transfer.browser.js"
const dispatched: string[] = []
const localApi = apiAssistant || apiActions || apiTransfer ||
    ["api-workspace", "api-transforms", "api-subviews", "api-period", "api-comparison"].some(name => scenario === name + ".browser.js")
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
            failedCheck?: { path?: (string | number)[] }
            validation?: { code: string; path: (string | number)[] }[]
            surface: "create" | "edit"
            toolCatalog?: { name: string }[]
            targets?: { index: number; table: string; field?: string; preserveDescription?: boolean }[]
            values?: { index: number; value: string | number | boolean }[]
            transformTargets?: { title: string; fields: { name: string; ref: string }[] }[]
            inputs?: { name: string }[]
            diagnostic?: string
            recentEdits?: { id: string; change: string }[][]
            focus?: { ownerId: string; part: string }
            layout?: { root?: { id: string; children: { id?: string; componentId?: string }[] } }
            groups?: { fields: { field: string; ref: string }[] }[]
            instruction: string
            dialogue?: { user?: string; assistant?: string; draft?: boolean }[]
            workingMemory?: { kind: string; text: string }[]
            knownDatasets?: { sourceId: string; tableName: string; columns: { name: string }[] }[]
            attention?: { sourceId: string; tableName: string }
            sources: { id: string; name: string }[]
            queries?: { id: string; sql?: string; parameters?: Record<string, unknown> }[]
            targetComponentId?: string
            inspectionTargets?: { componentId: string; field: string; targetRef?: string; canInspect: boolean }[]
            componentScope?: { targetComponentId: string }
            current?: boolean
            page?: { tool: string; args: unknown }
            selection?: { tableName: string }
            choices?: { label: string }[]
            reuse?: { tool: string; ref: string }
            revision?: number
            editable?: unknown[][]
            results: {
                ref: string
                tool: string
                data: { relations?: { id?: string; fromTable: string; toTable: string }[] }
            }[]
        }
        if (context.purpose === "source_descriptions") {
            const descriptions = context.targets?.map(({ index, table, field, preserveDescription }) => {
                const description = { index, text: "验收说明 " + (field ?? table) }
                if (!field) return description
                // The order probe scenario needs one unambiguous field. The wide-file scenario
                // changes its uncertain field on reanalysis to exercise both access transitions.
                const uncertain = scenario === "field-inspection.browser.js"
                    ? field !== "status"
                    : field === (preserveDescription ? "attr_40" : "attr_0")
                const analysis = field === "email"
                    ? { sensitivity: "sensitive", businessRole: "联系邮箱", reason: "个人联系方式" }
                    : uncertain
                        ? { sensitivity: "uncertain", businessRole: "其他属性", reason: "含义不清" }
                        : { sensitivity: "normal", businessRole: "业务属性", reason: "普通信息" }
                const dictionary = scenario === "source-dictionary.browser.js" && table === "payments" && field === "state" ||
                    scenario === "field-inspection.browser.js" && table === "orders" && field === "status"
                return { ...description, analysis: { ...analysis, dictionary } }
            })
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ descriptions }, "fill_descriptions")))
            return
        }
        if (context.purpose === "source_dictionary" && scenario === "source-dictionary.browser.js") {
            const mappings = context.values?.map(({ index, value }) => value === "PAID"
                ? { index, label: "支付成功", color: "green" } : { index, label: "支付失败", color: "red" })
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ mappings }, "fill_dictionary")))
            return
        }
        if (context.purpose === "source_dictionary" && scenario === "field-inspection.browser.js") {
            // Leave the recommended field unfilled until the user requests a translation in the workspace.
            const mappings = context.values?.map(({ index }) => ({ index, label: null }))
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ mappings }, "fill_dictionary")))
            return
        }
        if (context.purpose === "connection_test") {
            response.writeHead(200, { "content-type": "application/json" })
            response.end(JSON.stringify(chatToolReply({ ok: true }, "confirm_model_connection")))
            return
        }
        generationRequests++
        if (periodModel) {
            if (context.instruction.includes("工时") && context.surface === "edit" && !context.results.length) {
                const stats = context.queries?.find(q => q.id === "stats")
                if (stats?.sql !== "SELECT COUNT(id) AS paid_order_total FROM commerce_orders WHERE status = :p0" ||
                    stats.parameters?.p0 !== "paid") throw new Error("The saved query definition was lost across tables")
            }
            const reply = periodModel.reply(context, body)
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply))
            return
        }
        if (providerOffline) {
            response.writeHead(503).end()
            return
        }
        const lookup = ["请我选择", "按付款日选表", "确认当前表", "查看选定表的字段", "查下数据表结构", "再看下一页", "列出这些表", "介绍当前工作台", "重复读取记录结构", "核对本页统计口径"]
            .includes(context.instruction)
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
        const submit = (...operations: object[]) => call("propose_workspace", { operations })
        const update = (componentId: string, changes: object) => submit({ type: "component.update", componentId, changes })
        const display = context.surface === "edit" && displayCases.get(context.instruction)
        if (display) {
            const field = context.transformTargets?.find(t => t.title === display.title)?.fields.find(f => f.name === display.field)
            if (!field) throw new Error("Missing authorized transform target")
            displayCase = display
            return call("plan_transform", { targetRef: field.ref, requirement: context.instruction, scope: "value", output: "text" })
        }
        if (context.purpose === "write_transform" && displayCase && context.inputs?.[0]?.name === displayCase.field) {
            const { source } = displayCase
            displayCase = undefined
            return call("write_transform", { source })
        }
        if (context.purpose === "explain_failure") {
            if (context.toolCatalog?.length || context.results || context.queries || context.editable ||
                body.includes("fixture-rejected-candidate-never-replay")) throw new Error("Failure explanation received extra context")
            const text = context.instruction === "重复核对组件能力"
                ? "我重复查看了相同的组件说明，尚未提交工作台方案。可以继续使用已查到的说明调整方案。"
                : context.failedCheck?.path?.includes("title")
                ? "我已查看记录结构，但生成的标题未通过检查，尚未生成预览。可以指定标题后再试。"
                : "我没有生成通过检查的方案。可以缩小范围后重试。"
            return step({ kind: "finish", blocks: [{ kind: "explanation", text }] })
        }
        if (scenario === "assistant-followup.browser.js") {
            return response.writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify(chatToolReply(followupStep(context), "assistant_step")))
        }
        if (reply) {
            if ("step" in reply) return step(reply.step(context))
            const next = reply.call(context)
            return call(next.tool, next.args)
        }
        if (scenario === "source-dictionary.browser.js") {
            const target = context.inspectionTargets?.find(item => item.componentId === "list" && item.field === "state")
            if (!target?.targetRef) throw new Error("Missing visible field for a dictionary correction")
            const correction = { scope: "source", current: "支付成功", label: "已到账" }
            return call("inspect_field", { targetRef: target.targetRef, mode: "distinct", correction })
        }
        if (scenario === "assistant-controls.browser.js") {
            const create = "查看订单明细，可以搜索订单号和编号"
            const edit = "再加一个订单状态筛选，保留原来的搜索"
            if (/SO-\d{2}/u.test(input.messages[1]!.content)) throw new Error("Order rows reached the model")
            const target = { sourceId: context.sources[0]?.id, tableName: "orders" }
            const search = [
                { field: "reference", operator: "contains", label: "搜索订单号" },
                { field: "id", operator: "eq", label: "搜索编号" },
            ]
            if (context.instruction === edit && !context.results.length) return call("describe_workspace", {})
            if (!context.results.some(item => item.tool === "describe_dataset")) return call("describe_dataset", target)
            if (context.instruction === create) {
                return call("propose_workspace", { create: {
                    title: "订单明细",
                    queries: [{ id: "orders", datasourceId: target.sourceId, sql: "SELECT id, reference, status FROM orders ORDER BY id", limit: 20 }],
                    components: [{ type: "table", id: "list", title: "订单明细", queryId: "orders", controls: search }],
                } })
            }
            if (context.instruction !== edit || !context.dialogue?.some(turn => turn.user === create && turn.draft)) {
                throw new Error("Expected the order search request in the editor")
            }
            return call("propose_workspace", {
                operations: [{
                    type: "component.update", componentId: "list", changes: {
                        controls: [
                            { field: "reference", operator: "contains", label: "搜索订单号" },
                            { field: "id", operator: "eq", label: "搜索编号" },
                            { field: "status", operator: "eq", label: "订单状态" },
                        ],
                    },
                }],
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
        if (transformAI || transformReplies) {
            // Keep only operation names. Never copy actual model inputs into test logs.
            if (/Alpha|Beta|Gamma|guest-only-|private-diagnostic|private-error|=safe-|bindingFingerprint/.test(input.messages[1]!.content)) {
                transformSteps.push("unexpected_private_input")
                response.writeHead(400).end()
                return
            }
            if (transformReplies) {
                if (context.surface === "edit") {
                    const selected = Object.values(proposals).find(p => p.instruction === context.instruction)
                    const field = context.transformTargets?.find(t => t.title === selected?.title)?.fields.find(f => f.name === selected?.field)
                    if (selected && field) {
                        tableProposal = selected
                        transformSteps.push("plan")
                        return call("plan_transform", { targetRef: field.ref, scope: selected.scope, output: selected.output,
                            requirement: selected.instruction })
                    }
                }
                if (context.purpose === "write_transform" && tableProposal && context.inputs?.[0]?.name === tableProposal.field) {
                    transformSteps.push(context.diagnostic ?? "write")
                    return call("write_transform", { source: tableProposal.source })
                }
                transformSteps.push("unexpected_request")
                response.writeHead(400).end()
                return
            }
            if (context.surface === "edit" && context.instruction.includes("显示脚本")) {
                if (context.instruction.includes("两列")) {
                    const fields = context.transformTargets?.find(t => ["调整后列表", "验收列表"].includes(t.title))?.fields
                    const plan = (name: string) => ({ targetRef: fields?.find(f => f.name === name)?.ref,
                        requirement: context.instruction, fields: [name], scope: "value", output: "text" })
                    transformSteps.push("plan")
                    transformCase = "batch"
                    return call("plan_transform", { ...plan("id"), additional: [plan("status")] })
                }
                if (context.instruction.includes("订单趋势")) {
                    const count = context.transformTargets?.find((t) => t.title === "订单趋势")?.fields.find((field) => field.name === "total")
                    if (!count) throw new Error("Missing authorized transform target")
                    transformSteps.push("plan")
                    transformCase = "trend"
                    return call("plan_transform", { requirement: context.instruction, targetRef: count.ref, scope: "value", output: "number" })
                }
                const fields = context.transformTargets?.find((t) => t.title === "验收列表")?.fields
                const target = fields?.find((field) => field.name === "name")
                if (!target) throw new Error("Missing authorized transform target")
                transformSteps.push("plan")
                transformCase = context.instruction.includes("修复失败") ? "failedRepair"
                    : context.instruction.includes("多个函数") ? "entry"
                    : context.instruction.includes("星号") ? "syntax" : context.instruction.includes("首字") ? "runtime"
                    : context.instruction.includes("末尾") ? "repeat" : "valid"
                return call("plan_transform", { requirement: context.instruction, targetRef: target.ref,
                    ...(transformCase === "valid" ? { scope: "row", fields: ["name", "id", "status"] } : { scope: "value" }), output: "text" })
            }
            if (context.purpose === "write_transform") {
                if (transformCase === "batch" && context.inputs?.length === 1) {
                    transformSteps.push("write")
                    return call("write_transform", { source: "v => 'guest-only-batch-' + v" })
                }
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
            if (context.surface === "edit" && context.instruction === "把验收列表改名为调整后列表") {
                transformSteps.push("rename")
                return update("list", { title: "调整后列表" })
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
        if (context.surface === "edit" && !lookup) {
            if (scenario === "record-reuse.browser.js") {
                if (/Alpha|Beta|内部备注组|private-condition|private-result/.test(JSON.stringify(context))) throw new Error("Record details reached the model")
                if (context.instruction === "复制工单") return submit({ type: "component.copy", componentId: "tickets" })
                const recordEdit = context.instruction === "把编号放到副标题"
                    ? { kind: "place", field: "id", area: "subtitle" }
                    : { kind: "borrow", sourceId: "contacts", fields: [
                        { from: "customer", to: "name" }, { from: "id", to: "id" }, { from: "status", to: "status" },
                    ] }
                return update("tickets", { recordEdit })
            }
            if (context.componentScope && context.instruction === "改名为指定明细") {
                return update(context.componentScope.targetComponentId, { title: "指定明细" })
            }
            const detail = (drilldown: object) => update("daysChart", { drilldown })
            if (context.instruction === "点击每日订单查看抽屉列表") {
                return detail({ fields: ["id", "reference", "status", "placed_day"] })
            }
            if (context.instruction === "每日订单明细改用弹窗，标题改成订单详情，单号列改为订单编号") {
                return detail({ mode: "dialog", title: "订单详情", columns: [{ field: "reference", label: "订单编号" }] })
            }
            if (context.focus?.ownerId === "daysChart" && context.focus.part === "subview") {
                if (context.instruction === "里面的列表数据字段要用中文显示") return detail({ language: "zh" })
                if (context.instruction === "把单号放第一列") return detail({ columns: [{ field: "reference", order: 0, width: 210 }] })
                if (context.instruction === "改页面原列表的名称") return update("mainList", { title: "修改前确认" })
            }
            switch (context.instruction) {
                case "只把折线图的标题换成「每日变化」，保留柱状图": return update("trend", { title: "每日变化" })
                case "刚才那张图的布局权重调整为 2":
                    return submit({ type: "layout.patch", nodeId: context.recentEdits?.[0]?.[0]?.id, changes: { weight: 2 } })
                case "把每日变化放在最上面，再恢复默认权重":
                case "每日变化保持在最前面，还是默认权重": {
                    if (context.validation?.some(issue => issue.code === "unchanged"))
                        return step({ kind: "finish", blocks: [{ kind: "explanation", text: "已核对位置和权重，这次没有再改动。" }] })
                    const root = context.layout?.root
                    const first = root?.children.find(child => child.componentId !== "trend")
                    if (!root || !first) throw new Error("Missing layout context")
                    return submit({ type: "layout.move", nodeId: "trend", parentId: root.id, beforeId: first.componentId ?? first.id },
                        { type: "layout.patch", nodeId: "trend", changes: { weight: null } })
                }
                case "把每日变化换成饼图":
                    return step({ kind: "finish", blocks: [{ kind: "text", refs: [], text: "暂不支持饼图。" }] })
                case "统计里面的字段使用中文": return submit({ type: "fields.label", scope: "statistics", language: "zh" })
                case "同一个趋势再放个柱状图": return submit({ type: "component.derive", componentId: "trend", chartType: "bar" })
                case "把每日充值金额改为柱状图": return update("trend", { chartType: "bar" })
            }
        }
        const propose = (document: unknown) => call("propose_workspace", context.current ? { replace: document } : { create: document })
        const latest = context.results.at(-1)
        const planningRequest = "帮我做一个记录排查工作台，详细分析需要哪些功能、怎么布局"
        const layout = "顶部按编号搜索，下方列表展示编号、名称和状态"
        const decision = "只查看，不分派"
        if (context.instruction === planningRequest) {
            if (!latest) return call("describe_dataset", { sourceId: context.sources[0]?.id, tableName: "records" })
            if (latest.tool === "describe_dataset") return call("validate_query", { sourceId: context.sources[0]?.id, sql: "SELECT id FROM records" })
            return step({ kind: "finish", blocks: [{ kind: "text", refs: [],
                text: "建议" + layout + "，方便定位一条记录后核对进度。" }] })
        }
        const notes = [{ kind: "decision", text: decision }, { kind: "proposal", text: layout }]
        const hasNotes = notes.every(note => context.workingMemory?.some(item => item.kind === note.kind && item.text === note.text))
        if (context.instruction === decision) {
            if (!context.dialogue?.some(t => t.user === planningRequest && t.assistant?.includes(layout) && !t.draft))
                throw new Error("The previous proposal is missing from the discussion")
            if (!latest && !hasNotes) return call("organize_context", { notes })
            return step({ kind: "finish", blocks: [{ kind: "text", refs: [],
                text: "保留编号搜索和只读列表，去掉分派入口。" }] })
        }
        const fromDiscussion = context.instruction === "按刚才方案生成"
        if (fromDiscussion && latest?.tool !== "propose_workspace") {
            const records = context.knownDatasets?.find(item => item.sourceId === context.sources[0]?.id && item.tableName === "records")
            if (!hasNotes || !["id", "name", "status"].every(field => records?.columns.some(column => column.name === field)))
                throw new Error("Generation requires both discussion notes and the authorized records schema")
        }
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
        if (context.instruction === "最近一周" && context.dialogue?.some(exchange => exchange.user === "付款日")) {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "已收到日期范围。", refs: [] }] })
        }
        if (context.instruction === "打开订单流水明细") {
            const target = { sourceId: context.sources[0]?.id, tableName: "orders" }
            if (!latest) return call("describe_dataset", target)
            return call("propose_workspace", { create: {
                title: "流水明细",
                queries: [{ id: "flow", datasourceId: target.sourceId, sql: "SELECT reference, status, placed_day FROM orders" }],
                components: [{ type: "table", id: "list", title: "流水明细", queryId: "flow" }],
            } })
        }
        if (context.instruction === "用中文标题、状态标签和日期" || context.instruction === "单号改名") {
            if (latest?.tool === "propose_workspace") throw new Error("Live edit should be delivered directly")
            if (!latest || !context.reuse) return call("describe_workspace", {})
            const columns = context.instruction === "单号改名" ? [{ field: "reference", label: "订单编号" }] : [
                { field: "reference", label: "单号" },
                { field: "status", label: "订单状态" },
                { field: "placed_day", label: "下单日期" },
            ]
            return update("list", { columns })
        }
        if (context.instruction === "查找未命中的记录列表") {
            if (!context.attention) {
                if (!latest) return call("list_datasets", { search: "未命中的业务术语" })
                if (context.results.length === 1) return call("list_datasets", {})
                return step({ kind: "finish", blocks: [{ kind: "evidence", ref: latest.ref },
                    { kind: "question", text: "要使用目录中的哪张表？" }] })
            }
            if (!latest) return call("describe_dataset", context.attention)
            return call("propose_workspace", { create: {
                title: "已确认的记录列表",
                queries: [{ id: "records", datasourceId: context.sources[0]?.id, sql: "SELECT id FROM records" }],
                components: [{ type: "table", id: "list", title: "已确认的记录列表", queryId: "records" }],
            } })
        }
        if (context.instruction === "重复读取记录结构") {
            return call("describe_dataset", { sourceId: context.sources[0]?.id, tableName: "records" })
        }
        if (context.instruction === "重复核对组件能力") {
            return call("list_workspace_capabilities", { contract: "component.count" })
        }
        if (context.instruction === "记录明细的布局权重设为 2") {
            if (!latest) return call("describe_dataset", { tableName: "records" })
            if (context.editable) {
                if (context.editable[0]?.join(".") !== "candidate.layout.children.0.weight" || body.includes("private-invalid-width")) {
                    throw new Error("Unexpected correction disclosure")
                }
                return call("repair_proposal", { revision: context.revision, edits: [{ path: context.editable[0], op: "set", value: 2 }] })
            }
            return propose({
                title: "记录明细", queries: [{ id: "records", datasourceId: context.sources[0]?.id, sql: "SELECT name FROM records" }],
                components: [{ type: "table", id: "list", queryId: "records", title: "记录明细" }],
                layout: { id: "root", type: "container", direction: "horizontal",
                    children: [{ type: "component", componentId: "list", weight: "private-invalid-width" }] },
            })
        }
        if (context.instruction === "尝试补齐记录标题" || context.instruction === "连续缺少记录标题") {
            const datasourceId = context.sources[0]?.id
            const marker = "fixture-rejected-candidate-never-replay"
            const mismatch = () => step({ kind: "finish", blocks: [{ kind: "text", text: "修正协议不符合预期。", refs: [] }] })
            if (body.includes(marker)) return mismatch()
            if (latest?.tool === "propose_workspace") {
                if (!latest.ref) return mismatch()
                return step({ kind: "finish", blocks: [{ kind: "draft", ref: latest.ref }] })
            }
            if (!latest && !context.editable) return call("describe_dataset", { sourceId: datasourceId, tableName: "records" })
            const candidate = {
                title: "",
                queries: [{ id: "records", datasourceId, sql: "SELECT id, name FROM records", limit: 3 }],
                components: [{ id: "list", title: "记录明细", type: "table", queryId: "records" }],
            }
            if (!context.editable) return propose({ ...candidate, description: context.instruction === "连续缺少记录标题" ? marker : "本轮记录说明" })
            if (!isDeepStrictEqual(context.editable[0], ["candidate", "title"])) return mismatch()
            return call("repair_proposal", { revision: context.revision, edits: [{
                path: context.editable[0], op: "set", value: context.instruction === "尝试补齐记录标题" ? "已修正的记录工作台" : "",
            }] })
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
        if (context.instruction === "按字段编号" && context.selection && context.dialogue?.some(t => t.assistant?.includes("按编号"))) {
            return step({ kind: "finish", blocks: [{ kind: "text", text: "已收到选定对象。", refs: [] }] })
        }
        if (context.instruction === "确认当前表" && context.selection) {
            if (!latest) return call("list_datasets", {})
            return step({ kind: "finish", blocks: [{
                kind: "question", text: "是否继续？", options: [{ label: "当前表", ref: latest.ref + ":0" }],
            }] })
        }
        if (context.instruction === "查看选定表的字段" && (context.selection || context.attention)) {
            if (!latest) return call("describe_dataset", context.selection ?? context.attention)
            return step({ kind: "finish", blocks: [{ kind: "evidence", ref: latest.ref }] })
        }
        if (context.instruction === "再看下一页") {
            if (!latest) return context.selection
                ? call("describe_dataset", { ...context.selection, cursor: 40 })
                : call("list_datasets", { cursor: 20 })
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
                id, sql: "SELECT " + fields.join(", ") + " FROM " + id, datasourceId: context.sources.find(({ name }) => name === source)?.id, limit: 3,
            }))
            const next = queries[described.length]
            if (next) return call("describe_dataset", { sourceId: next.datasourceId, tableName: next.id })
            return call("propose_workspace", { followUp: true, create: {
                title: separate ? "客户目录" : "记录和客户", queries,
                components: requests.map(({ id, title }) => ({ id, title, type: "table", queryId: id })),
            } })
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
            submit({ type: "workspace.rename", title: "已修改的记录" })
            return
        }
        if (context.targetComponentId) {
            const threshold = /超过\s*(\d+)/u.exec(context.instruction)?.[1]
            const edit = {
                ...(threshold && { display: { type: "threshold-alert", props: { threshold: Number(threshold) } } }),
                ...(context.instruction.includes("待付款") && { filters: [{ field: "status", operator: "eq", value: "待付款" }] }),
            }
            update(context.targetComponentId, edit)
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
        if (!fromDiscussion && described.length < tables.length) {
            call("describe_dataset", { sourceId: datasourceId, tableName: tables[described.length] })
            return
        }
        if (context.current && context.instruction === "增加图表") {
            submit(
                { type: "query.add", query: {
                    id: "status_totals", datasourceId, limit: 20,
                    sql: "SELECT status, COUNT(id) AS total FROM records GROUP BY status ORDER BY status",
                } },
                { type: "component.add", component: {
                    id: "chart", type: "chart", chartType: "bar", title: "各状态记录数",
                    queryId: "status_totals", xField: "status", yField: "total",
                } },
            )
            return
        }
        if (context.instruction.includes("文件订单")) {
            const document = {
                title: "文件订单工作台",
                queries: [{
                    id: "orders", datasourceId,
                    sql: 'SELECT o."订单号", o."金额", c."姓名" AS "客户名称" FROM "订单" o LEFT JOIN "客户" c ON o."客户编号" = c."客户编码"',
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
            const orders = storeOrderWorkspace(datasourceId)
            const components = orders.components.map((item, index) => item.type === "placeholder" ? item : {
                ...item, pageFilters: item.pageFilters?.map(({ valueType: _type, ...control }) =>
                    index ? { ref: control.id, field: control.field } : control),
            })
            call("propose_workspace", { create: {
                title: orders.title, description: orders.description, components,
                queries: [{ id: "orders", datasourceId, sql: "SELECT id, store, status FROM store_orders ORDER BY id", limit: 20 }],
            },
            })
            return
        }
        if (context.instruction.includes("订单") && /告警|阈值/.test(context.instruction)) {
            const filters = [
                { id: "status", label: "订单状态", field: "status", operator: "eq", defaultValue: "open" },
                { id: "day", label: "下单日期", field: "placed_day", operator: "range" },
            ]
            const pageFilters = filters.map(({ id, field }) => ({ ref: id, field }))
            const document = {
                title: "订单统计工作台",
                queries: [{
                    id: "orders", datasourceId, limit: 5,
                    sql: "SELECT id, reference, status, placed_day FROM orders WHERE visible = :visible ORDER BY id",
                    parameters: { visible: 1 },
                }],
                components: [
                    { type: "count", id: "total", title: "订单总数", queryId: "orders", pageFilters: filters },
                    {
                        type: "count", id: "alert", title: "订单量告警", queryId: "orders", pageFilters,
                        display: { type: "threshold-alert", props: { threshold: 10 } },
                    },
                    {
                        type: "table", id: "orders-list", title: "订单列表", queryId: "orders", pageFilters,
                        controls: [
                            { id: "reference", label: "订单号", field: "reference", operator: "contains" },
                        ],
                    },
                    {
                        type: "detail", id: "order-details", title: "订单详情", queryId: "orders",
                        rowFrom: { componentId: "orders-list" },
                    },
                ],
            }
            propose(document)
            return
        }
        if (context.instruction.includes("筛选") && context.instruction.includes("详情")) {
            const document = {
                title: "可交互记录工作台",
                queries: [{
                    id: "records",
                    datasourceId,
                    sql: "SELECT id, name, status FROM records ORDER BY id",
                    limit: 2,
                }],
                components: [
                    {
                        id: "records-list",
                        type: "table",
                        title: "记录列表",
                        queryId: "records",
                        controls: [
                            { id: "name", label: "名称", field: "name", operator: "contains" },
                            { id: "status", label: "状态", field: "status", operator: "eq" },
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
            controls: [{ id: "id", label: "搜索内容", field: "id", operator: "eq" }],
        }]
        const document = {
            title: context.instruction.includes("修改") ? "已修改的记录" : "记录工作台",
            description: "测试数据",
            queries: [
                {
                    id: "records",
                    datasourceId,
                    sql: "SELECT id, name, status FROM records ORDER BY id",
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
if (!storage.db.prepare("SELECT id FROM datasources WHERE name = ?").get("验收测试库")) {
    const id = randomUUID()
    storage.db.prepare("INSERT INTO datasources(id, name, engine, encrypted_config, created_at) VALUES (?, ?, 'sqlite', ?, ?)")
        .run(id, "验收测试库", storage.seal({ path }), new Date().toISOString())
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
        const names = db.prepare<[], { name: string }>("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all()
        const fields = db.prepare<[string], { name: string }>("SELECT name FROM pragma_table_xinfo(?) WHERE hidden <> 1")
        const tables = names.map(({ name }) => ({ name, columns: fields.all(name) }))
        new MetadataStore(storage).save(id, { ...emptyDatasourcePreferences(), access: testAccess(tables) })
    } finally { db.close() }
}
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
    provider: `http://127.0.0.1:${address.port}/v1`, generationRequests, ...((transformAI || transformReplies) && { transformSteps }) }))
const url = await listenForBrowser(options => app.listen(options))
process.send({ origin: url })
const close = async () => {
    await app.close()
    storage.close()
    provider.close()
}
process.once("SIGINT", () => void close().then(() => process.exit(0)))
process.once("SIGTERM", () => void close().then(() => process.exit(0)))
