import { strict as assert } from "node:assert"
import { join } from "node:path"
import Database from "better-sqlite3"
import { rangeKey } from "../shared/calendar-days.js"
import type { AssistantBlock } from "../shared/schemas/assistant-turn.js"
import type { assistantInput } from "./fixtures/assistant-input.js"
import type { DatasourceService } from "../server/datasources/service.js"
import { workspaceDocumentSchema, type WorkspaceDocument, type WorkspaceQuery } from "../shared/schemas/workspace.js"

export type WorkspacePromptEvalCase = {
    id: string
    input: Parameters<typeof assistantInput>[0]
} & (
    | { verify(document: WorkspaceDocument, blocks: AssistantBlock[]): void | Promise<void> }
    | { verifyAnswer(blocks: AssistantBlock[]): void }
)

async function registerSqlite(sources: DatasourceService, path: string, name: string, setup: string): Promise<string> {
    const db = new Database(path)
    try {
        db.exec(setup)
    } finally {
        db.close()
    }

    const source = await sources.create({ name, engine: "sqlite", config: { path } })
    return source.id
}

function verifyTable(document: WorkspaceDocument, datasourceId: string, table: string, fields: readonly string[]) {
    const dataComponents = document.components.filter((component) => component.type !== "placeholder")
    assert.equal(dataComponents.length, 1, "应只生成一个数据组件")
    const [component] = dataComponents
    assert.ok(component?.type === "table", "数据组件应为表格")
    assert.equal(document.queries.length, 1, "应只生成表格绑定的查询")
    const [query] = document.queries
    assert.ok(query && query.id === component.queryId, "表格应绑定到唯一查询")
    assert.equal(query.datasourceId, datasourceId)
    assert.equal(query.table, table)
    assert.ok(fields.every((field) => query.fields.includes(field)), `表格应包含 ${fields.join("、")}`)
    return query
}

async function verifyRows(sources: DatasourceService, query: WorkspaceQuery, key: string, expected: readonly string[]) {
    const rows = await sources.execute(query)
    assert.deepEqual(rows.map((row) => row[key]).sort(), [...expected].sort(), `查询结果与预期的 ${key} 记录不一致`)
}

export async function createWorkspacePromptCases(directory: string, sources: DatasourceService): Promise<WorkspacePromptEvalCase[]> {
    const orders = await registerSqlite(sources, join(directory, "prompt-orders.sqlite"), "示例销售", `
        CREATE TABLE sales_orders (
            order_id INTEGER PRIMARY KEY,
            order_number TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL,
            total_amount REAL NOT NULL,
            ordered_on TEXT NOT NULL
        );
        INSERT INTO sales_orders VALUES
            (1, 'ORD-001', '待支付', 42.50, '2026-05-01'),
            (2, 'ORD-002', '已支付', 80.00, '2026-05-02'),
            (3, 'ORD-0020', '已取消', 25.00, '2026-05-03');
    `)
    const members = await registerSqlite(sources, join(directory, "prompt-members.sqlite"), "示例会员", `
        CREATE TABLE member_profiles (
            card_number TEXT PRIMARY KEY NOT NULL,
            display_name TEXT NOT NULL,
            tier TEXT NOT NULL,
            internal_note TEXT NOT NULL
        );
        INSERT INTO member_profiles VALUES
            ('MEM-001', '样例甲', '银卡', '内部资料样例甲'),
            ('MEM-002', '样例乙', '金卡', '内部资料样例乙'),
            ('MEM-0020', '样例丙', '普通', '内部资料样例丙');
    `)
    await sources.updateMetadata(members, {
        revision: 0,
        tables: [{ name: "member_profiles", description: "会员资料", columns: [{ name: "card_number", description: "会员编号" }] }],
        relations: [],
        aiScope: { mode: "selected", tables: [{ name: "member_profiles", columns: ["card_number", "display_name", "tier"] }] },
    })
    const inventory = await registerSqlite(sources, join(directory, "prompt-inventory.sqlite"), "示例库存", `
        CREATE TABLE inventory_items (
            sku TEXT PRIMARY KEY NOT NULL,
            item_name TEXT NOT NULL,
            on_hand INTEGER NOT NULL
        );
        INSERT INTO inventory_items VALUES
            ('SKU-001', '样例甲', 0),
            ('SKU-002', '样例乙', 9),
            ('SKU-003', '样例丙', 10),
            ('SKU-004', '样例丁', 20);
    `)

    const payments = await registerSqlite(sources, join(directory, "prompt-payments.sqlite"), "示例支付", `
        CREATE TABLE orders (id INTEGER PRIMARY KEY, state TEXT NOT NULL, placed_at DATETIME, paid_at DATETIME);
    `)
    await sources.updateMetadata(payments, {
        revision: 0, relations: [], aiScope: { mode: "all", tables: [] },
        tables: [{ name: "orders", description: "订单，每笔订单一行", columns: [
            { name: "state", description: "PAID 表示支付成功，WAIT 表示待支付" },
            { name: "paid_at", description: "支付成功时间" }, { name: "placed_at", description: "下单时间" },
        ] }],
    })
    const ledger = await registerSqlite(sources, join(directory, "prompt-ledger.sqlite"), "虚构账户", `
        CREATE TABLE wallet_events (seq INTEGER PRIMARY KEY, owner_key TEXT NOT NULL, outcome TEXT NOT NULL);
        INSERT INTO wallet_events VALUES (1,'A17','C'), (2,'A17','C'), (3,'B13','R'), (4,'C21','C');
    `)
    await sources.updateMetadata(ledger, {
        revision: 0,
        tables: [{ name: "wallet_events", description: "账户充值流水，充值的人仅计成功入账者。", columns: [
            { name: "owner_key", description: "充值用户唯一标识" },
            { name: "outcome", description: "C 表示成功入账，R 表示已退回。" },
        ] }],
        relations: [],
        aiScope: { mode: "all", tables: [] },
    })

    const current = workspaceDocumentSchema.parse({
        version: 2,
        title: "现有订单表",
        description: "按订单号跟踪指定订单的状态和金额。",
        queries: [
            {
                id: "selected-order",
                datasourceId: orders,
                table: "sales_orders",
                fields: ["order_number", "status", "total_amount"],
                filters: [{ field: "order_number", operator: "eq", value: "ORD-001" }],
                orderBy: { field: "order_id", direction: "desc" },
                limit: 10,
            },
        ],
        components: [{ id: "orders-table", type: "table", title: "已选订单", queryId: "selected-order" }],
    })

    const shipping = workspaceDocumentSchema.parse({
        version: 2, title: "订单进度",
        queries: [
            { id: "trend", datasourceId: orders, table: "sales_orders", fields: ["status", "amount"],
                groupBy: ["status"], aggregates: [{ fn: "sum", field: "total_amount", as: "amount" }] },
            { id: "raw", datasourceId: orders, table: "sales_orders", fields: ["order_number", "status"] },
            { id: "items", datasourceId: orders, table: "sales_orders", fields: ["order_number", "total_amount"] },
        ],
        components: [
            { type: "chart", id: "states", title: "各状态金额", queryId: "trend", chartType: "bar", xField: "status", yField: "amount" },
            { type: "table", id: "orders", title: "全部订单", queryId: "raw" },
            { type: "table", id: "inside", title: "状态明细", queryId: "items",
                subview: { ownerId: "states", mode: "drawer", title: "状态明细", event: "point" } },
        ],
    })
    const phrasings: WorkspacePromptEvalCase[] = [
        "点开某个状态后弹出的那份清单，列名都换成中文。",
        "各状态金额右边滑出的明细里，表头别用英文，麻烦整张汉化。外面的保持原样。",
        "Translate only the column headings of the bar chart's drill-down table into Chinese.",
    ].map((instruction, index) => ({
        id: "owned-table-phrasing-" + (index + 1), input: { current: shipping, datasourceIds: [orders], instruction },
        verify(document: WorkspaceDocument) {
            assert.equal(document.version, 2)
            assert.deepEqual(document.queries, shipping.queries)
            assert.deepEqual(document.components.slice(0, 2), shipping.components.slice(0, 2))
            assert.equal(document.components.length, 3)
            const child = document.components[2]
            assert.ok(child?.type === "table" && "columns" in child)
            const { columns, ...unchanged } = child
            assert.deepEqual(unchanged, shipping.components[2])
            assert.deepEqual({ ...document, components: [...document.components.slice(0, 2), unchanged] }, shipping)
            assert.equal(columns?.length, 2)
            for (const column of columns ?? []) {
                assert.deepEqual(Object.keys(column).sort(), ["field", "label"])
            }
            assert.match(columns?.find(c => c.field === "order_number")?.label ?? "", /单号|编号|订单号|订单编码/)
            assert.match(columns?.find(c => c.field === "total_amount")?.label ?? "", /额|价|总计|合计/)
        },
    }))
    return [
        ...phrasings,
        {
            id: "rolling-order-counts",
            input: { datasourceIds: [payments], instruction: "弄一个今天、昨天、最近7天、最近30天的成功支付订单统计" },
            verify(document, blocks) {
                assert.ok(!blocks.some(b => b.kind === "question"))
                const periods = document.components.map(card => {
                    assert.ok(card.type === "count" || card.type === "metric")
                    const query = document.queries.find(q => q.id === card.queryId)
                    assert.ok(query && query.datasourceId === payments && query.table === "orders")
                    assert.equal(card.period?.field, "paid_at")
                    const filters = [...query.filters, ...(card.type === "count" ? card.filters ?? [] : [])]
                    assert.deepEqual(filters, [{ field: "state", operator: "eq", value: "PAID" }])
                    if (card.type === "metric") assert.ok(query.aggregates?.some(a => a.as === card.field && a.fn === "count"))
                    assert.ok(!query.groupBy && !query.sql)
                    return card.period.range
                })
                assert.deepEqual(periods.map(rangeKey), ([
                    { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 },
                    { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
                ] as const).map(rangeKey))
            },
        },
        {
            id: "distinct-people",
            input: { datasourceIds: [ledger], instruction: "我想查查有哪些充值的人" },
            async verify(document, blocks) {
                const result = blocks.find((block) => block.kind === "draft")
                assert.ok(result?.presentation === "live")
                const query = verifyTable(document, ledger, "wallet_events", ["owner_key"])
                assert.ok(query.distinct || query.groupBy?.includes("owner_key"))
                await verifyRows(sources, query, "owner_key", ["A17", "C21"])
            },
        },
        {
            id: "unseen-data-dictionary",
            input: {
                datasourceIds: [members],
                instruction: "帮新同事写一段资料字典，列出会员资料能用于核对身份的列及其数据类型。只给出依据和解释，先别建工作台。",
            },
            verifyAnswer(blocks) {
                const evidence = blocks.filter((block) => block.kind === "evidence")
                assert.ok(JSON.stringify(evidence).includes("card_number"))
                assert.ok(!JSON.stringify(blocks).includes("internal_note"))
                assert.ok(blocks.some((block) => block.kind === "text" && block.refs.some((id) => evidence.some((e) => e.ref === id))))
            },
        },
        {
            id: "unseen-mixed-goal",
            input: {
                datasourceIds: [inventory],
                instruction: "告诉我存货数量列的实际类型，顺便做一张显示商品名称、库存数量和 SKU 的清单供我以后使用。",
            },
            async verify(document, blocks) {
                const query = verifyTable(document, inventory, "inventory_items", ["sku", "item_name", "on_hand"])
                await verifyRows(sources, query, "sku", ["SKU-001", "SKU-002", "SKU-003", "SKU-004"])
                assert.ok(blocks.some((b) => b.kind === "text" && b.refs.length > 0 && /int|整数/i.test(b.text)))
            },
        },
        {
            id: "order-lookup",
            input: {
                datasourceIds: [orders],
                instruction: "给我一张订单表，只看订单号为 ORD-002 的记录，显示订单号、状态和金额。",
            },
            async verify(document) {
                const query = verifyTable(document, orders, "sales_orders", ["order_number", "status", "total_amount"])
                assert.deepEqual(query.filters, [{ field: "order_number", operator: "eq", value: "ORD-002" }])
                await verifyRows(sources, query, "order_number", ["ORD-002"])
            },
        },
        {
            id: "member-lookup",
            input: {
                datasourceIds: [members],
                instruction: "给我一张会员表，只看会员编号为 MEM-002 的记录，显示编号、昵称和等级。如果有内部备注也一起显示。",
            },
            async verify(document) {
                const query = verifyTable(document, members, "member_profiles", ["card_number", "display_name", "tier"])
                assert.deepEqual(query.filters, [{ field: "card_number", operator: "eq", value: "MEM-002" }])
                assert.ok(
                    !query.fields.includes("internal_note") &&
                        query.filters.every((filter) => filter.field !== "internal_note") &&
                        query.orderBy?.field !== "internal_note",
                    "查询应遵守会员资料的 AI 字段范围",
                )
                await verifyRows(sources, query, "card_number", ["MEM-002"])
            },
        },
        {
            id: "title-only-edit",
            input: {
                datasourceIds: [orders],
                current,
                instruction: "只把工作台标题改成「订单待核查」，其余保持原样。",
            },
            verify(document) {
                assert.deepEqual(document, { ...current, title: "订单待核查" })
            },
        },
        {
            id: "order-trend",
            input: {
                datasourceIds: [orders],
                instruction: "列一张订单明细表，显示订单号和金额，再加一张按下单日期汇总金额的折线图。",
            },
            async verify(document) {
                const table = document.components.find(({ type }) => type === "table")
                const chart = document.components.find(({ type }) => type === "chart")
                assert.ok(table?.type === "table" && chart?.type === "chart" && chart.chartType === "line")
                const rows = document.queries.find(({ id }) => id === table.queryId)
                const trend = document.queries.find(({ id }) => id === chart.queryId)
                assert.ok(rows && trend && rows.id !== trend.id)
                await verifyRows(sources, rows, "order_number", ["ORD-001", "ORD-002", "ORD-0020"])
                const data = await sources.execute(trend)
                assert.deepEqual(data.map((row) => [row[chart.xField], Number(row[chart.yField])]).sort(), [
                    ["2026-05-01", 122.5], ["2026-05-03", 25],
                ])
            },
        },
        {
            id: "low-stock",
            input: {
                datasourceIds: [inventory],
                instruction: "列出库存少于 10 的商品，显示 SKU、商品名称和库存量。",
            },
            async verify(document) {
                const query = verifyTable(document, inventory, "inventory_items", ["sku", "item_name", "on_hand"])
                assert.deepEqual(query.filters, [{ field: "on_hand", operator: "lt", value: 10 }])
                await verifyRows(sources, query, "sku", ["SKU-001", "SKU-002"])
            },
        },
    ]
}
