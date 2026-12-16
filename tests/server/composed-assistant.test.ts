import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const rows = {
    id: "rows", datasourceId, table: "members", fields: ["id", "name", "amount"],
    filters: [{ field: "name", operator: "eq", value: "private-guard" }],
}
const people = { type: "table", id: "people", title: "名单", queryId: rows.id }
const orders = { type: "table", id: "orders", title: "订单", queryId: "sales" }
const current = workspaceV2DocumentSchema.parse({
    version: 2, title: "业务", queries: [rows, { ...rows, id: "sales", table: "orders" }], components: [people, orders],
})
const rename = { kind: "rename", targetId: people.id, title: "会员名单" }
const width = { kind: "columnWidth", targetId: people.id, field: "name", width: 168 }
const detail = { kind: "addRowDetail", targetId: people.id, title: "会员详情" }
const cards = { kind: "cards", titleField: "name" }
const update = (targetId: string) => ({ kind: "update", targetId, aspect: "recordView" })
const patch = (componentId: string) => ({ type: "component.update", componentId, changes: { recordView: cards } })

async function run(instruction: string, actions: object[], operations?: object[], key: "valid" | "missing" | "restricted" = "valid") {
    const columns = [
        { name: "id", type: "INTEGER", ...(key !== "missing" && { primaryKeyPosition: 1 }) },
        { name: "name", type: "TEXT" }, { name: "amount", type: "INTEGER" },
    ]
    const preferences = emptyDatasourcePreferences()
    if (key === "restricted") preferences.access = { tables: [{ name: rows.table, columns: [{ name: "id", filter: false }] }] }
    const source = {
        getPublic: () => ({ id: datasourceId, name: "test", engine: "sqlite" as const }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences, warnings: [], tables: [rows.table, "orders"].map(name => ({ name, kind: "table" as const, columns })),
        }),
    }
    let requests = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-guard/)
            return toolCall("plan_workspace", { actions })
        },
        async request(context) {
            requests++
            assert.doesNotMatch(JSON.stringify(context), /private-guard/)
            assert.ok(operations, "The server should resolve this plan without another model call")
            assert.deepEqual((context as { editPlan?: object }).editPlan, {
                actions: actions.filter(action => "kind" in action && action.kind === "update"),
            })
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations } })
        },
    }))
    const before = structuredClone(current)
    const blocks = await assistant.turn(assistantInput({ current, instruction, datasourceIds: [datasourceId] }), turnOptions)
    assert.deepEqual(current, before)
    assert.equal(blocks.length, 1)
    const [block] = blocks
    if (block?.kind === "draft") {
        assert.equal(block.mode, "edit")
        assert.deepEqual(block.document.queries, current.queries)
        assert.equal(requests, operations ? 1 : 0)
    }
    return { block, requests }
}

test("a server-compiled rename and a model-proposed view update on another table both survive in either order", async () => {
    const change = update(orders.id)
    for (const actions of [[rename, change], [change, rename]]) {
        const { block } = await run("名单改名为会员名单，订单改成卡片", actions, [patch(orders.id)])
        assert.ok(block?.kind === "draft")
        assert.deepEqual(block.document.components, [{ ...people, title: rename.title }, { ...orders, recordView: cards }])
    }
})

test("a provider echoing a local rename cannot suppress, replace or override the remaining card edit", async () => {
    const actions = [rename, update(orders.id)]
    const instruction = "名单改名为会员名单，订单改成卡片"
    const echo = { type: "component.rename", componentId: people.id, title: rename.title }
    for (const repeat of [echo, { type: "component.update", componentId: people.id, changes: { title: rename.title } }]) {
        const { block } = await run(instruction, actions, [repeat, patch(orders.id)])
        assert.ok(block?.kind === "draft")
        assert.deepEqual(block.document.components, [{ ...people, title: rename.title }, { ...orders, recordView: cards }])
    }
    await assert.rejects(run(instruction, actions, [echo]), { reason: "ai_invalid_workspace" })
    await assert.rejects(run(instruction, actions, [{ ...echo, title: "错改" }, patch(orders.id)]), { reason: "ai_invalid_workspace" })
})

test("a view update retains the planned size, column width and number format on the same table", async () => {
    const display = { format: "number", precision: 2 }
    const { block } = await run("名单改卡片，组件占半行，姓名列宽 168，金额保留两位小数", [
        width, update(people.id), { kind: "resize", targetId: people.id, width: "half" },
        { kind: "formatField", targetId: people.id, field: "amount", role: "column", display },
    ], [patch(people.id)])
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{
        ...people, layout: { width: "half" }, recordView: cards,
        columns: [{ field: "name", width: width.width }, { field: "amount", ...display }],
    }, orders])
})

test("adding row details with a rename and width change uses the authorized key without regenerating the query", async () => {
    const { block } = await run("名单改名为会员名单，姓名列宽 168，增加行详情", [rename, detail, width])
    assert.ok(block?.kind === "draft" && block.document.version === 2)
    const [table, peer, added] = block.document.components
    assert.equal(block.document.components.length, 3)
    assert.deepEqual(table, { ...people, title: rename.title, columns: [{ field: "name", width: width.width }] })
    assert.deepEqual(peer, orders)
    assert.ok(added?.type === "detail" && added.queryId === rows.id && added.title === detail.title)
    assert.deepEqual(added.rowFrom, { componentId: people.id, keyField: "id" })
})

test("a model-proposed card view cannot replace the requested row detail", async () => {
    const change = update(people.id)
    for (const actions of [[detail, change], [change, detail]]) {
        const { block } = await run("名单改成卡片，并能查看会员详情", actions, [patch(people.id)])
        assert.ok(block?.kind === "draft" && block.document.version === 2)
        assert.equal(block.document.components.length, 3)
        assert.deepEqual(block.document.components.slice(0, 2), [{ ...people, recordView: cards }, orders])
        const added = block.document.components.at(-1)
        assert.ok(added?.type === "detail" && added.queryId === rows.id && added.title === detail.title)
        assert.deepEqual(added.rowFrom, { componentId: people.id, keyField: "id" })
    }
})

test("an unavailable or non-filterable primary key blocks the whole composition before model generation", async () => {
    for (const key of ["missing", "restricted"] as const) {
        const { block, requests } = await run("名单增加行详情并改成卡片", [detail, update(people.id)], undefined, key)
        assert.equal(requests, 0)
        assert.ok(block?.kind === "question")
        assert.match(block.text, /主键|权限/)
    }
})

test("a reply targeting the wrong table or skipping a requested update cannot commit a partial edit", async () => {
    const change = update(orders.id)
    for (const [actions, operations] of [
        [[rename, change], [patch(people.id)]],
        [[width, change, update(people.id)], [patch(orders.id)]],
        [[rename, change], [patch(orders.id), { type: "component.update", componentId: people.id, changes: { title: "另一个名字" } }]],
    ] as const) {
        const { block, requests } = await run("按要求同时调整两张表", [...actions], [...operations])
        assert.ok(requests > 0)
        assert.equal(block?.kind, "question")
    }
})

test("the assistant keeps the private query when renaming a count and applying its own filter", async () => {
    const total = { type: "count", title: "总数", id: "total", queryId: rows.id }
    const doc = workspaceV2DocumentSchema.parse({ ...current, queries: [rows], components: [people, total] })
    const title = "高额会员"
    const filters = [{ field: "amount", operator: "gt", value: 100 }]
    const source = {
        getPublic: () => ({ id: datasourceId, name: "会员", engine: "sqlite" as const }),
        isScopeCurrent: () => true,
        describe: async () => ({
            tables: [{ name: rows.table, columns: rows.fields.map(name => ({ name, type: name === "name" ? "TEXT" : "INTEGER" })) }],
            preferences: emptyDatasourcePreferences(), warnings: [],
        }),
    }
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() {
            return toolCall("plan_workspace", { actions: [
                { kind: "rename", targetId: total.id, title }, { kind: "update", targetId: total.id, aspect: "countFilters" },
            ] })
        },
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-guard/)
            return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: {
                operations: [{ type: "component.update", componentId: total.id, changes: { filters } }],
            } })
        },
    }))
    const [result] = await assistant.turn(assistantInput({
        current: doc, datasourceIds: [datasourceId], instruction: "总数改名为高额会员，只统计 amount 大于 100 的记录",
    }), turnOptions)
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document, { ...doc, components: [people, { ...total, title, filters }] })
})
