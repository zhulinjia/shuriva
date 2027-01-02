import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { matchesEdit } from "../../server/workspaces/editing/operations.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { mergeInsertion } from "../../server/workspaces/editing/insertion.js"
import { modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { fixturePrepareRead, fixtureSchema } from "../fixtures/assistant-input.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { assertClarification, scriptedTurn, assistantInput, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => fixtureSchema({
        warnings: [],
        tables: [{ name: "data", columns: [{ name: "city", type: "TEXT" }, { name: "amount", type: "INTEGER" }] }],
    }),
}
const grouped = {
    id: "q",
    datasourceId: id,
    table: "data",
    fields: ["city", "total"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT city, SUM(amount) AS total FROM data GROUP BY city",
    annotations: { measures: [{ field: "amount", fn: "sum", as: "total" }], dimensions: ["city"] },
}
const rows = {
    id: "rows",
    datasourceId: id,
    table: "data",
    fields: ["city", "amount"],
    operation: { id: "data.query", version: 2 } as const,
    sql: "SELECT city, amount FROM data",
}
const chart = { id: "sales", title: "地区销售", type: "chart", chartType: "bar", queryId: "q", xField: "city", yField: "total",
    appearance: { grid: false, xTitle: "private-caption" }, analysis: { summary: true } }
const table = { id: "list", type: "table", title: "明细", queryId: "rows" }
const peer = { ...chart, id: "peer", chartType: "line", title: "走势" }
const original = workspaceDocumentSchema.parse({
    version: 3, title: "销售", queries: [grouped, rows], components: [chart, table, peer],
})
const task = { datasourceIds: [id], current: original, instruction: "把地区销售改名为销售额" }
const patch = (links: unknown, componentId = "sales") => ({
    operations: [{ type: "component.update", componentId, changes: { links } }],
})
const action = { kind: "update", targetId: "sales", aspect: "links" } as const

test("grouped charts independently support private drilldowns", () => {
    const available = planningCapabilities(original.components, original)
    assert.ok(available.peer?.includes("subview"))
    assert.ok(available.sales?.includes("subview"))
    assert.ok(!available.sales?.includes("links"))
})

test("the model cannot add chart targets through creation or an incremental plan", async () => {
    const rejected = { ...original, components: [{ ...chart, links: [table.id] }, table, peer] }
    assert.equal(workspaceDocumentSchema.safeParse(rejected).success, false)
    assertClarification(await scriptedTurn(source, { datasourceIds: [id], instruction: "按地区显示销售额，点击联动明细和走势" },
        "create", () => rejected, "data"))
    for (const actions of [[action], [{ type: "component.update", componentId: table.id, changes: { rowDetail: { linkFromId: chart.id } } }]]) {
        assert.equal(modelOperations.safeParse({ operations: actions }).success, false)
    }
    for (const links of [null, [], [table.id], ["peer", "peer"], ["sales"], ["missing"]]) {
        assert.equal(prepareWorkspaceEdit(original, patch(links)), undefined)
        assert.equal(prepareWorkspaceEdit(original, patch(links, table.id)), undefined)
    }
})

test("row details are confined to their parent without changing either chart", async () => {
    const keyed = { ...source, describe: async () => ({
        ...await source.describe(),
        tables: [{ name: "data", columns: [{ name: "city", type: "TEXT", nullable:false, primaryKeyPosition: 1 }, { name: "amount", type: "INTEGER" }] }],
    }) }
    const assistant = new WorkspaceAssistant(keyed, () => ({
        async request(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-caption|linkTargets/)
            return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: table.id, changes: { rowDetail: {  } } }] })
        },
    }))
    const current = workspaceDocumentSchema.parse({...original,queries:[grouped,{...rows,identity:"city"}]})
    const [block] = await assistant.turn(assistantInput({ ...task,current, instruction: "查看所选行详情" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.queries, current.queries)
    assert.deepEqual(block.document.components.slice(0, 3), original.components)
    const detail = block.document.components.at(-1)
    assert.ok(detail?.type === "detail" && detail.queryId === table.queryId)
    assert.deepEqual(detail.rowFrom, { componentId: table.id, keyField: "city" })
})

test("removing components never rewrites surviving bindings", async () => {
    const remove = (targetId: string) => ({ type: "component.remove", componentId: targetId } as const)
    for (const targets of [["peer"], ["peer", "list"], ["sales"]]) {
        const operations = targets.map(remove)
        const assistant = new WorkspaceAssistant(source, () => ({
            async request() {
                return toolCall("propose_workspace", { operations })
            },
        }))
        const [block] = await assistant.turn(assistantInput({ ...task, instruction: "删除指定组件" }), turnOptions)
        assert.ok(block?.kind === "draft")
        const document = block.document
        const expected = original.components.filter(c => !targets.includes(c.id))
        assert.deepEqual(document.components, expected)
        assert.deepEqual(document.queries, targets.includes("list") ? [original.queries[0]] : original.queries)
        if (targets.length === 1 && targets[0] === "peer") {
            const lost = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, title: "改名" }, table] })
            assert.ok(!matchesEdit(original, lost, { type: "structure", operations: [{ type: "component.remove", componentId: "peer" }] }))
        }
    }
    assert.deepEqual(original.components[0], chart)
})

test("copies and renames preserve local chart settings, insertion remaps local collisions", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() { return toolCall("propose_workspace", { operations: [{ type: "component.copy", componentId: "sales" }] }) },
    }))
    const [copy] = await assistant.turn(assistantInput({ ...task, instruction: "复制地区销售" }), turnOptions)
    assert.ok(copy?.kind === "draft")
    const copied = copy.document.components[1]
    assert.ok(copied?.type === "chart")
    assert.deepEqual(copied, { ...chart, title: copied.title, id: copied.id })
    const renamed = await scriptedDraft(source, task, "replace", (visible) => {
        const document = visible as typeof original
        const item = document.components[0]!
        assert.ok(item.type === "chart")
        item.title = "销售额"
        return { ...document,queries:document.queries.map(({id})=>({id})) }
    })
    assert.deepEqual(renamed.components[0], { ...chart, title: "销售额" })
    const merged = mergeInsertion(original, original, "end")
    assert.ok(merged?.version === 3)
    assert.deepEqual(merged.components.slice(0, 3), original.components)
    const added = merged.components[3]
    assert.ok(added?.type === "chart")
    assert.notEqual(added.id, chart.id)
    assert.notEqual(added.queryId, chart.queryId)
    assert.deepEqual(added, { ...chart, id: added.id, queryId: added.queryId })
})

test("a compiled chart copy retains the same shared page filter and its protected default", async () => {
    const pageFilters = [{ id: "area", field: "city", label: "地区", valueType: "text", operator: "eq", defaultValue: "private-area" }]
    const current = workspaceDocumentSchema.parse({ ...original, components: [{ ...chart, pageFilters }, table, peer] })
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() { return toolCall("propose_workspace", { operations: [{ type: "component.copy", componentId: "sales" }] }) },
    }))
    const [copy] = await assistant.turn(assistantInput({ ...task, current, instruction: "复制这张图并保留筛选" }), turnOptions)
    assert.ok(copy?.kind === "draft")
    const chartCopy = copy.document.components[1]
    assert.ok(chartCopy?.type === "chart")
    assert.deepEqual(chartCopy.pageFilters, pageFilters)
})
