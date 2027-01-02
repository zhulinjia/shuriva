import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import {
    fixtureAccess, fixturePrepareRead, fixtureSchema, assertClarification, assistantInput, toolCall, turnOptions, unavailableExplanation,
} from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const rows = {
    id: "rows", operation: queryOperation, datasourceId, table: "members", sql: "SELECT id, name, amount FROM members WHERE name = :private", identity: "id", fields: ["id", "name", "amount"],
    parameters: { private: "private-guard" },
}
const people = { type: "table", id: "people", title: "名单", queryId: rows.id }
const orders = { type: "table", id: "orders", title: "订单", queryId: "sales" }
const current = workspaceDocumentSchema.parse({
    version: 3, title: "业务", queries: [rows, { ...rows, id: "sales", table: "orders", sql: "SELECT id, name, amount FROM orders WHERE name = :private" }], components: [people, orders],
})
const rename = { type: "component.update", componentId: people.id, changes: { title: "会员名单" } }
const width = { type: "component.update", componentId: people.id, changes: { columns: [{ field: "name", width: 168 }] } }
const detail = { type: "component.update", componentId: people.id, changes: { rowDetail: { title: "会员详情" } } }
const cards = { kind: "cards", titleField: "name" }
const patch = (componentId: string) => ({ type: "component.update", componentId, changes: { recordView: cards } })

async function run(instruction: string, operations: object[], key: "valid" | "missing" | "restricted" = "valid") {
    const columns = [
        { name: "id", type: "INTEGER", ...(key !== "missing" && { primaryKeyPosition: 1 }) },
        { name: "name", type: "TEXT" }, { name: "amount", type: "INTEGER" },
    ]
    const preferences = emptyDatasourcePreferences()
    preferences.access = fixtureAccess({ members: key === "restricted" ? ["name", "amount"] : rows.fields, orders: rows.fields })
    const source = {
        getPublic: () => ({ id: datasourceId, name: "test", engine: "sqlite" as const }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences, warnings: [], tables: [rows.table, "orders"].map(name => ({ name, kind: "table" as const, columns })),
        }),
    }
    let requests = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") {
                assert.doesNotMatch(JSON.stringify(context), /private-guard|rows|orders|SELECT/)
                return unavailableExplanation(context, options)
            }
            requests++
            if (key !== "valid" && requests>1) {
                assert.doesNotMatch(JSON.stringify(context),/private-row/)
                return {kind:"finish",blocks:[{kind:"question",text:"无法核实主键或权限，请确认。", options:[]}]}
            }
            if(key==="valid")assert.match(JSON.stringify(context), /private-guard/)
            assert.ok(!("editPlan" in (context as object)))
            return toolCall("propose_workspace", { operations })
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
        assert.equal(requests, 1)
    }
    return { block, requests }
}

test("a rename and a view update on another table both survive in either order", async () => {
    const change = patch(orders.id)
    for (const actions of [[rename, change], [change, rename]]) {
        const { block } = await run("名单改名为会员名单，订单改成卡片", actions)
        assert.ok(block?.kind === "draft")
        assert.deepEqual(block.document.components, [{ ...people, title: rename.changes.title }, { ...orders, recordView: cards }])
    }
})

test("a proposal can deliver the rename alone or with a further change, conflicting titles still fail", async () => {
    const instruction = "名单改名为会员名单，订单改成卡片"
    const echo = { type: "component.update", componentId: people.id, changes: { title: rename.changes.title } }
    const { block } = await run(instruction, [echo, patch(orders.id)])
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{ ...people, title: rename.changes.title }, { ...orders, recordView: cards }])
    const partial = (await run(instruction, [echo])).block
    assert.ok(partial?.kind === "draft")
    assert.deepEqual(partial.document.components, [{ ...people, title: rename.changes.title }, orders])
    assertClarification([(await run(instruction, [rename, { ...echo, changes: { title: "错改" } }, patch(orders.id)])).block!])
})

test("a view update retains the requested size, column width and heading on the same table", async () => {
    const display = { label: "总额" }
    const { block } = await run("名单改卡片，组件权重改为 2，姓名列宽 168，金额改名总额", [
        width, patch(people.id), { type: "layout.patch", nodeId: people.id, changes: { weight: 2 } },
        { type: "component.update", componentId: people.id, changes: { columns: [{ field: "amount", ...display }] } },
    ])
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{
        ...people, recordView: cards,
        columns: [{ field: "name", width: width.changes.columns[0]!.width }, { field: "amount", ...display }],
    }, orders])
    assert.equal(block.document.layout?.children[0]?.weight, 2)
})

test("adding row details with a rename and width change uses the authorized key without regenerating the query", async () => {
    const { block } = await run("名单改名为会员名单，姓名列宽 168，增加行详情", [rename, detail, width])
    assert.ok(block?.kind === "draft" && block.document.version === 3)
    const [table, peer, added] = block.document.components
    assert.equal(block.document.components.length, 3)
    assert.deepEqual(table, { ...people, title: rename.changes.title, columns: [{ field: "name", width: width.changes.columns[0]!.width }] })
    assert.deepEqual(peer, orders)
    assert.ok(added?.type === "detail" && added.queryId === rows.id && added.title === detail.changes.rowDetail.title)
    assert.deepEqual(added.rowFrom, { componentId: people.id, keyField: "id" })
})

test("a model-proposed card view cannot replace the requested row detail", async () => {
    const change = patch(people.id)
    for (const actions of [[detail, change], [change, detail]]) {
        const { block } = await run("名单改成卡片，并能查看会员详情", actions)
        assert.ok(block?.kind === "draft" && block.document.version === 3)
        assert.equal(block.document.components.length, 3)
        assert.deepEqual(block.document.components.slice(0, 2), [{ ...people, recordView: cards }, orders])
        const added = block.document.components.at(-1)
        assert.ok(added?.type === "detail" && added.queryId === rows.id && added.title === detail.changes.rowDetail.title)
        assert.deepEqual(added.rowFrom, { componentId: people.id, keyField: "id" })
    }
})

test("an unavailable primary key blocks the composition and hides the workspace from the model", async () => {
    for (const key of ["missing", "restricted"] as const) {
        const { block, requests } = await run("名单增加行详情并改成卡片", [detail, patch(people.id)], key)
        assert.ok(requests <= 2)
        assert.ok(block?.kind === "question")
        assert.match(block.text, /主键|权限/)
    }
})

test("a proposal may update multiple targets and rejects conflicting changes", async () => {
    const change = patch(orders.id)
    const first = await run("调整两张表", [rename, patch(people.id)])
    assert.ok(first.block?.kind === "draft")
    assert.deepEqual(first.block.document.components, [{ ...people, title: rename.changes.title, recordView: cards }, orders])
    const second = await run("调整两张表", [width, change])
    assert.ok(second.block?.kind === "draft")
    assert.deepEqual(second.block.document.components, [{ ...people, columns: [{ field: "name", width: width.changes.columns[0]!.width }] },
        { ...orders, recordView: cards }])
    const conflict = await run("调整两张表", [rename, change,
        { type: "component.update", componentId: people.id, changes: { title: "另一个名字" } }])
    assert.ok(conflict.requests > 0)
    assert.equal(conflict.block?.kind, "question")
})

test("the assistant keeps the original query when renaming a count and applying its own filter", async () => {
    const total = { type: "count", title: "总数", id: "total", queryId: rows.id }
    const doc = workspaceDocumentSchema.parse({ ...current, queries: [rows], components: [people, total] })
    const title = "高额会员"
    const filters = [{ field: "amount", operator: "gt", value: 100 }]
    const source = {
        getPublic: () => ({ id: datasourceId, name: "会员", engine: "sqlite" as const }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({
            tables: [{ name: rows.table, columns: rows.fields.map(name => ({ name, type: name === "name" ? "TEXT" : "INTEGER", ...(name === "id" && { primaryKeyPosition: 1 }) })) }],
            warnings: [],
        }),
    }
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input) {
            assert.match(JSON.stringify(input), /private-guard/)
            return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: total.id, changes: { title,filters } }] })
        },
    }))
    const [result] = await assistant.turn(assistantInput({
        current: doc, datasourceIds: [datasourceId], instruction: "总数改名为高额会员，只统计 amount 大于 100 的记录",
    }), turnOptions)
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document, { ...doc, components: [people, { ...total, title, filters }] })
})
