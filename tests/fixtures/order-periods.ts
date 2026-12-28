import type Database from "better-sqlite3"
import { chatToolReply } from "./chat-tool-reply.js"

// The browser fixture's server clock is 2026-05-03. Include the day before
// each rolling window, the next day and an unpaid order on the current day.
export function seedPeriodOrders(db: Database.Database) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'commerce_orders'").get()) return
    db.exec(`
        CREATE TABLE commerce_orders(id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, created_at DATETIME NOT NULL);
        INSERT INTO commerce_orders VALUES
            ('SO-01', 'paid', '2026-05-03 00:00:00'),
            ('SO-02', 'paid', '2026-05-03 12:00:00'),
            ('SO-03', 'paid', '2026-05-02 23:59:59'),
            ('SO-04', 'paid', '2026-04-27 00:00:00'),
            ('SO-05', 'paid', '2026-04-26 23:59:59'),
            ('SO-06', 'paid', '2026-04-04 00:00:00'),
            ('SO-07', 'paid', '2026-04-03 23:59:59'),
            ('SO-08', 'paid', '2026-05-04 00:00:00'),
            ('SO-09', 'open', '2026-05-03 10:00:00');
        CREATE TABLE work_tickets(id INTEGER PRIMARY KEY, hours INTEGER NOT NULL);
        INSERT INTO work_tickets VALUES (1, 5), (2, 8);
    `)
}

type Context = {
    purpose?: string
    correction?: string
    validation?: { path: (string | number)[] }[]
    instruction: string
    dialogue?: { user?: string; draft?: boolean }[]
    sources: { id: string }[]
    results: { tool: string }[]
}

function batch(...calls: ReturnType<typeof chatToolReply>[]) {
    const reply = calls[0]!
    reply.choices[0]!.message.tool_calls = calls.map((call, i) => ({
        ...call.choices[0]!.message.tool_calls[0]!, id: "read_" + i,
    }))
    return reply
}

const periods = [
    { title: "今天", range: { type: "calendar", unit: "day" } },
    { title: "昨天", range: { type: "calendar", unit: "day", offset: -1 } },
    { title: "最近 7 天", range: { type: "rolling", unit: "day", count: 7 } },
    { title: "最近 30 天", range: { type: "rolling", unit: "day", count: 30 } },
]
const hoursMeasures = [
    { fn: "sum", as: "total_hours", title: "工单总工时" },
    { fn: "avg", as: "average_hours", title: "工单平均工时" },
]

export function orderPeriodModel() {
    const requestBytes: number[] = []
    let step = 0
    let corrected = false
    return {
        requestBytes,
        reply(context: Context, body: string) {
            requestBytes.push(Buffer.byteLength(body))
            if (/SO-\d\d/u.test(body)) throw new Error("Order rows reached the model")
            const create = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
            const hours = context.instruction.includes("工时")
            if (context.correction && context.validation?.some(issue => issue.path.includes("field"))) {
                corrected = true
                return chatToolReply({}, "replan")
            }
            if (context.purpose === "edit_plan") {
                step = corrected ? 3 : 0
                const outputs = (hours ? hoursMeasures : periods).map(() => "metric")
                return chatToolReply({ delivery: { goal: "edit", requirements: [{ requirement: context.instruction }] }, actions: [{ kind: "add", outputs }] }, "plan_workspace")
            }
            const sourceId = context.sources[0]!.id
            const target = { sourceId, tableName: "commerce_orders" }
            const tickets = { sourceId, tableName: "work_tickets" }
            if (context.instruction === create) {
                if (!context.results.length) return chatToolReply({ ...target, delivery: { goal: "create", requirements: [{ requirement: create }] } }, "describe_dataset")
                return chatToolReply({ mode: "create", presentation: "live", candidate: {
                    version: 2, title: "订单管理", queries: [{
                        id: "orders", datasourceId: sourceId,
                        sql: "SELECT id, status, created_at FROM commerce_orders ORDER BY id ASC", limit: 20,
                    }],
                    components: [{ id: "list", type: "table", queryId: "orders", title: "订单列表", controls: [
                        { field: "id", label: "订单号", operator: "contains" },
                        { field: "status", label: "订单状态", operator: "eq" },
                    ] }],
                } }, "propose_workspace")
            }
            const index = step++
            const useAliases = corrected
            if (useAliases) corrected = false
            if (hours) {
                if (!index) return batch(chatToolReply({}, "describe_workspace"), chatToolReply(tickets, "describe_dataset"),
                    chatToolReply({ category: "component" }, "list_workspace_capabilities"))
                const operations = hoursMeasures.flatMap(({ fn, as, title }) => [
                    { type: "query.add", query: {
                        id: "tickets_" + fn, datasourceId: sourceId,
                        sql: `SELECT ${fn.toUpperCase()}(hours) AS ${as} FROM work_tickets`,
                    } },
                    { type: "component.add", component: {
                        type: "metric", id: "hours_" + fn, title, queryId: "tickets_" + fn, field: useAliases ? as : fn,
                    } },
                ])
                return chatToolReply({ mode: "operations", presentation: "live", candidate: { operations } }, "propose_workspace")
            }
            if (!context.dialogue?.some(turn => turn.user === create && turn.draft)) throw new Error("Order conversation lost")
            if (!index) return batch(chatToolReply({}, "describe_workspace"), chatToolReply({}, "list_datasets"))
            if (index === 1) return batch(chatToolReply(target, "describe_dataset"),
                chatToolReply({ category: "component" }, "list_workspace_capabilities"))
            if (index === 2) return chatToolReply({ category: "query" }, "list_workspace_capabilities")
            // The model emits the function name instead of the only output alias.
            return chatToolReply({ mode: "operations", presentation: "live", candidate: { operations: [
                { type: "query.add", query: {
                    id: "stats",
                    datasourceId: sourceId,
                    sql: "SELECT COUNT(id) AS paid_order_total FROM commerce_orders WHERE status = :p0",
                    parameters: {"p0":"paid"},
                } },
                ...periods.map(({ title, range }, i) => ({
                    type: "component.add", beforeId: "list", component: {
                        type: "metric", id: "m" + i, title, queryId: "stats", field: useAliases ? "paid_order_total" : "count",
                        period: { field: "created_at", range },
                    },
                })),
            ] } }, "propose_workspace")
        },
    }
}
