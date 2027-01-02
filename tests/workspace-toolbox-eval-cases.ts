import { fixtureAccess } from "./fixtures/assistant-input.js"
import { queryOperation } from "../shared/schemas/workspace-query.js"
import { strict as assert } from "node:assert"
import type { WorkspacePromptEvalCase } from "./workspace-prompt-eval-cases.js"
import type { DatasourceService } from "../server/datasources/service.js"
import { executeWorkspaceComponent } from "../server/workspaces/runtime.js"
import { workspaceDocumentSchema, type WorkspaceControl, type WorkspaceDocument, type WorkspaceRuntimeParams } from "../shared/schemas/workspace.js"
import { createWorkspaceScenarioData } from "./fixtures/workspace-scenario-data.js"

function findTable(document: WorkspaceDocument, sourceId: string, table: string) {
    for (const component of document.components) {
        if (component.type !== "table") continue
        const query = document.queries.find(
            ({ id, table: name, datasourceId }) => id === component.queryId && name === table && datasourceId === sourceId,
        )
        if (query) return component
    }
    assert.fail("缺少预期数据表的组件绑定。")
}

function findControl(component: ReturnType<typeof findTable>, field: string, operator: WorkspaceControl["operator"]) {
    const control = ("controls" in component ? component.controls : undefined)?.find(
        (candidate) => candidate.field === field && candidate.operator === operator,
    )
    assert.ok(control, "缺少预期字段的筛选控件。")
    return control.id
}

type ToolboxCase = Exclude<WorkspacePromptEvalCase, { verifyAnswer: unknown }>

export async function createWorkspaceToolboxCases(directory: string, sources: DatasourceService) {
    const { ordersPath, servicesPath } = createWorkspaceScenarioData(directory)
    const sales = await sources.create({ name: "演示销售库", engine: "sqlite", config: { path: ordersPath } })
    const services = await sources.create({ name: "演示客户业务库", engine: "sqlite", config: { path: servicesPath } })
    await sources.updateMetadata(services.id, {
        revision: 0, tables: [], relations: [],
        access: fixtureAccess({ subscriptions:["subscription_code","expires_on"], member_cards:["card_no","nickname","membership_band"],
            inventory:["sku_code","label","stock_count"], composite_records:["group_key","local_key"] }),
    })
    await sources.updateMetadata(sales.id, {
        revision: 0,
        tables: [
            {
                name: "sales_orders",
                description: "销售订单和履约进度",
                columns: [
                    { name: "reference_code", description: "给客户看的订单号" },
                    { name: "fulfillment_state", description: "履约状态，待付款存为 open，已付款存为 paid，已归档存为 archived。" },
                    { name: "gross_total", description: "订单总金额" },
                ],
            },
        ],
        relations: [],
        access: fixtureAccess({ sales_orders: ["order_key", "reference_code", "fulfillment_state", "gross_total", "placed_day"] }),
    })
    const verifyRows = async (
        document: WorkspaceDocument,
        componentId: string,
        field: string,
        expected: string[],
        params?: WorkspaceRuntimeParams,
    ) => {
        const rows = await executeWorkspaceComponent(sources, document, componentId, params)
        assert.deepEqual(rows.map((row) => row[field]).sort(), [...expected].sort())
    }

    const datesFilter = { id: "dates", label: "下单日期", field: "placed_day", operator: "range", valueType: "date" } as const
    const currentCount: WorkspaceDocument = {
        version: 3, title: "订单", description: "",
        queries: [{
            id: "orders", datasourceId: sales.id, table: "sales_orders", operation: queryOperation,
            sql: "SELECT reference_code, fulfillment_state, placed_day FROM sales_orders",
            fields: ["reference_code", "fulfillment_state", "placed_day"], limit: 20, offset: 0, filters: [],
        }],
        components: [
            { id: "table", type: "table", title: "明细", queryId: "orders", pageFilters: [datesFilter] },
            { id: "alert", type: "count", title: "待处理", queryId: "orders", pageFilters: [datesFilter],
                display: { type: "threshold-alert", props: { threshold: 10 } } },
        ],
    }
    const statusFilter = { id: "state", field: "fulfillment_state", label: "状态", operator: "eq", valueType: "text" } as const
    const pageFilters = [datesFilter, { ...statusFilter, defaultValue: "open" }]
    const orders = currentCount.queries[0]!
    const members = { id: "members", operation: queryOperation, identity: "card_no", sql: "SELECT card_no, nickname, membership_band FROM member_cards", datasourceId: services.id, table: "member_cards", fields: ["card_no", "nickname", "membership_band"] }
    const cases: (ToolboxCase & { reference: WorkspaceDocument })[] = [
        {
            id: "targeted-count-edit",
            reference: workspaceDocumentSchema.parse({
                ...currentCount,
                components: [currentCount.components[0], {
                    ...currentCount.components[1],
                    filters: [{ field: "fulfillment_state", operator: "eq", value: "open" }],
                    display: { type: "threshold-alert", props: { threshold: 20 } },
                }],
            }),
            input: {
                datasourceIds: [sales.id], current: currentCount, targetComponentId: "alert",
                instruction: "只统计待付款的订单，继续跟随下单日期筛选。超过 20 笔才提醒，其他设置照旧。",
            },
            async verify(document) {
                assert.equal(document.version, 3)
                assert.deepEqual(document.queries, currentCount.queries)
                assert.deepEqual(document.components[0], currentCount.components[0])
                const card = document.components[1]
                assert.ok(card?.type === "count")
                assert.deepEqual(card.pageFilters, [datesFilter])
                assert.deepEqual(card.filters, [{ field: "fulfillment_state", operator: "eq", value: "open" }])
                assert.deepEqual(card.display, { type: "threshold-alert", props: { threshold: 20 } })
                const params = { controls: { dates: { from: "2026-06-01" } } }
                assert.equal(Number((await executeWorkspaceComponent(sources, document, card.id, params))[0]?.count), 2)
                assert.equal((await executeWorkspaceComponent(sources, document, "table", params)).length, 4)
            },
        },
        {
            id: "count-and-table-filters",
            reference: workspaceDocumentSchema.parse({
                ...currentCount,
                components: [
                    { ...currentCount.components[0], pageFilters },
                    { ...currentCount.components[1], pageFilters, display: { type: "threshold-alert", props: { threshold: 2 } } },
                ],
            }),
            input: {
                datasourceIds: [sales.id],
                instruction: "做一个订单工作台，表格列出订单号、下单日期和状态。默认状态是 open，可以改成其他状态或清空。日期区间和状态要同时筛选表格和订单计数卡。订单计数超过 2 时在卡上显示「需要处理」。",
            },
            async verify(document) {
                assert.equal(document.version, 3)
                const table = findTable(document, sales.id, "sales_orders")
                assert.ok("pageFilters" in table && table.pageFilters)
                const status = table.pageFilters.find(control => control.field === "fulfillment_state" && control.operator === "eq")
                const dates = table.pageFilters.find(control => control.field === "placed_day" && control.operator === "range")
                assert.ok(status?.defaultValue === "open" && dates)
                const card = document.components.find((item) => item.type === "count")
                assert.ok(card?.type === "count")
                for (const filter of [status, dates]) {
                    assert.deepEqual(card.pageFilters?.find(control => control.id === filter.id), filter)
                }
                assert.equal(card.display?.type, "threshold-alert")
                assert.equal(card.display.props.threshold, 2)
                const controls = { [status.id]: "open", [dates.id]: { from: "2026-06-01", to: "2026-06-03" } }
                await verifyRows(document, table.id, "reference_code", ["SO-002", "SO-005"], { controls })
                const rows = await executeWorkspaceComponent(sources, document, card.id, { controls })
                assert.equal(Number(rows[0]?.count), 2)
            },
        },
        {
            id: "member-lookup-and-detail",
            reference: workspaceDocumentSchema.parse({
                version: 3, title: "会员", queries: [members],
                components: [
                    { type: "table", id: "cards", title: "会员卡", queryId: members.id,
                        controls: [{ id: "card", field: "card_no", label: "卡号", operator: "eq", valueType: "text" }] },
                    { type: "detail", id: "detail", title: "会员详情", queryId: members.id,
                        rowFrom: { componentId: "cards", keyField: "card_no" } },
                ],
            }),
            input: {
                datasourceIds: [services.id],
                instruction: "做一个会员工作台。表格里显示会员卡号、昵称和等级。加一个可以输入完整卡号做精确筛选的控件，点击一条记录可以查看该会员详情。",
            },
            async verify(document) {
                const table = findTable(document, services.id, "member_cards")
                const card = findControl(table, "card_no", "eq")
                assert.equal(document.version, 3)
                const detail = document.components.find(
                    (component) => component.type === "detail" && component.rowFrom?.componentId === table.id,
                )
                assert.ok(detail, "需要绑定到表格的会员详情。")
                await verifyRows(document, table.id, "card_no", ["0012"], { controls: { [card]: "0012" } })
                await verifyRows(document, table.id, "card_no", ["012"], { controls: { [card]: "012" } })
                await verifyRows(document, detail.id, "card_no", ["012"], { rowKey: "012" })
            },
        },
        {
            id: "status-and-amount",
            reference: workspaceDocumentSchema.parse({
                version: 3, title: "销售订单", queries: [{ ...orders, sql: "SELECT reference_code, fulfillment_state, gross_total FROM sales_orders", fields: ["reference_code", "fulfillment_state", "gross_total"] }],
                components: [{ type: "table", id: "table", title: "订单", queryId: orders.id, controls: [
                    statusFilter, { id: "total", field: "gross_total", label: "金额", operator: "range", valueType: "number" },
                ] }],
            }),
            input: {
                datasourceIds: [sales.id],
                instruction: "做一张销售订单表，显示订单号、履约状态和订单金额。我要能同时输入完整状态值和选择金额区间来筛选，可以清空条件。",
            },
            async verify(document) {
                const table = findTable(document, sales.id, "sales_orders")
                const status = findControl(table, "fulfillment_state", "eq")
                const amount = findControl(table, "gross_total", "range")
                await verifyRows(document, table.id, "reference_code", ["SO-002"], {
                    controls: { [status]: "open", [amount]: { from: "10.50", to: "19.50" } },
                })
                await verifyRows(document, table.id, "reference_code", ["SO-0020"], {
                    controls: { [status]: "paid", [amount]: { to: "19.50" } },
                })
            },
        },
        {
            id: "subscription-date-range",
            reference: workspaceDocumentSchema.parse({
                version: 3, title: "订阅到期",
                queries: [{ operation: queryOperation, id: "subs", sql: "SELECT subscription_code, expires_on FROM subscriptions", datasourceId: services.id, table: "subscriptions", fields: ["subscription_code", "expires_on"] }],
                components: [{ type: "table", id: "table", title: "订阅", queryId: "subs",
                    controls: [{ id: "expires", field: "expires_on", label: "到期日期", operator: "range", valueType: "date" }] }],
            }),
            input: {
                datasourceIds: [services.id],
                instruction: "生成一张订阅到期表，显示订阅编号和到期日期。我要能自行选择起止日期，包含开始和结束当天。",
            },
            async verify(document) {
                const table = findTable(document, services.id, "subscriptions")
                const dates = findControl(table, "expires_on", "range")
                await verifyRows(document, table.id, "subscription_code", ["SUB-1", "SUB-2"], {
                    controls: { [dates]: { from: "2026-06-01", to: "2026-06-02" } },
                })
                await verifyRows(document, table.id, "subscription_code", ["SUB-2", "SUB-3"], {
                    controls: { [dates]: { from: "2026-06-02" } },
                })
            },
        },
        {
            id: "inventory-quantity-range",
            reference: workspaceDocumentSchema.parse({
                version: 3, title: "商品库存",
                queries: [{ operation: queryOperation, id: "stocks", sql: "SELECT sku_code, label, stock_count FROM inventory", datasourceId: services.id, table: "inventory", fields: ["sku_code", "label", "stock_count"] }],
                components: [{ type: "table", id: "table", title: "库存", queryId: "stocks",
                    controls: [{ id: "stock", field: "stock_count", label: "库存数", operator: "range", valueType: "integer" }] }],
            }),
            input: {
                datasourceIds: [services.id],
                instruction: "列出商品编号、名称和库存数，用户可以输入库存的最小值和最大值，用于查看不同库存区间。",
            },
            async verify(document) {
                const table = findTable(document, services.id, "inventory")
                const quantity = findControl(table, "stock_count", "range")
                await verifyRows(document, table.id, "sku_code", ["SKU-0", "SKU-1"], {
                    controls: { [quantity]: { from: "0", to: "9" } },
                })
                await verifyRows(document, table.id, "sku_code", ["SKU-2", "SKU-3"], {
                    controls: { [quantity]: { from: "10" } },
                })
            },
        },
        {
            id: "two-independent-sources",
            reference: workspaceDocumentSchema.parse({
                version: 3, title: "日常工作台",
                queries: [
                    { ...orders, sql: "SELECT reference_code, fulfillment_state FROM sales_orders WHERE reference_code = :code", fields: ["reference_code", "fulfillment_state"],
                        parameters:{ code:"SO-002" } },
                    { ...members, sql: "SELECT card_no, nickname FROM member_cards WHERE card_no = :card", fields: ["card_no", "nickname"], parameters:{ card:"0012" } },
                ],
                components: [
                    { type: "table", id: "table", title: "订单", queryId: orders.id },
                    { type: "table", id: "cards", title: "会员", queryId: members.id },
                ],
            }),
            input: {
                datasourceIds: [sales.id, services.id],
                instruction: "在同一个日常工作台显示两张各自独立查询的表。第一张显示订单号等于 SO-002 的订单号和状态。第二张显示卡号等于 0012 的会员卡号和昵称。",
            },
            async verify(document) {
                const orders = findTable(document, sales.id, "sales_orders")
                const members = findTable(document, services.id, "member_cards")
                await verifyRows(document, orders.id, "reference_code", ["SO-002"])
                await verifyRows(document, members.id, "card_no", ["0012"])
            },
        },
    ]
    return cases.map(({ reference, ...sample }) => ({
        ...sample,
        async checkFixture() { await sample.verify(reference, []) },
    }))
}
