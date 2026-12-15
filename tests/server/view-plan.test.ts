import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [{ name: "day", type: "TEXT" }, { name: "total", type: "INTEGER" }] }],
    }),
}
const current = workspaceV2DocumentSchema.parse({
    version: 2, title: "趋势",
    queries: [{ id: "daily", datasourceId: id, table: "data", fields: ["day", "total"],
        filters: [{ field: "day", operator: "eq", value: "private-guard" }] }],
    components: [
        { id: "trend", title: "统计", type: "chart", chartType: "line", queryId: "daily", xField: "day", yField: "total" },
        { id: "rows", title: "明细", type: "table", queryId: "daily" },
    ],
})

async function run(action: object, document = current) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.doesNotMatch(JSON.stringify(input), /private-guard|queryId|xField/)
            return toolCall("plan_workspace", { actions: [action] })
        },
        async request() { throw Error("A resolved view must not be planned twice") },
    }))
    const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction: "调整展示" }), turnOptions)
    return block
}

const add = { kind: "addView", targetId: "trend", chartType: "bar" }
test("an already represented display from the ordinary tool path is not a new revision", async () => {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "other" }] }) },
        async request() {
            const component = { ...current.components[0], id: "redundant" }
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.add", component }] } })
        },
    }))
    const [answer] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "原图也保留" }), turnOptions)
    assert.equal(answer?.kind, "text")
})

test("a request for both types only fills the gap, conflicting removal cannot delete the source", async () => {
    const submit = async (actions: object[]) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions }) },
            async request() { throw Error("This plan needs no second decision") },
        }))
        const [answer] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "两种都保留" }), turnOptions)
        return answer
    }
    const both = await submit([{ ...add, chartType: "line" }, add])
    assert.ok(both?.kind === "draft")
    assert.deepEqual(both.document.components.map((item) => item.type === "chart" ? item.chartType : item.type), ["line", "bar", "table"])
    for (const action of [add, { ...add, kind: "changeView" }, { kind: "update", targetId: "trend", aspect: "query" }]) {
        assert.equal((await submit([action, { kind: "remove", targetId: "trend" }]))?.kind, "question")
    }
})

test("a planned addition cannot be silently redirected to a standalone query", async () => {
    let requests = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["table"] }] }) },
        async request() {
            requests++
            return toolCall("query_dataset", { independent: true, mode: "rows", sourceId: id, tableName: "data", fields: ["day"] })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "加一张表" }), turnOptions)
    assert.equal(result?.kind, "question")
    assert.equal(requests, 2)
})

test("another display preserves all queries and components, including private filters, then becomes idempotent", async () => {
    for (const [position, index] of [[undefined, 1], ["start", 0], ["end", 2], ["before", 0]] as const) {
        const result = await run({ ...add, position })
        assert.ok(result?.kind === "draft" && result.document.version === 2)
        const next = result.document
        assert.deepEqual(next.queries, current.queries)
        const chart = next.components[index]
        assert.ok(chart?.type === "chart" && chart.id !== "trend")
        assert.deepEqual(chart, { ...current.components[0], id: chart.id, chartType: "bar", title: "统计（柱状图）" })
        assert.deepEqual(next.components.filter((c) => c.id !== chart.id), current.components)
        assert.equal((await run(add, next))?.kind, "text")
    }
})

test("explicit replacement and copy have different effects and invalid targets never write", async () => {
    const change = await run({ ...add, kind: "changeView" })
    assert.ok(change?.kind === "draft")
    assert.deepEqual(change.document.components, [{ ...current.components[0], chartType: "bar" }, current.components[1]])
    const copy = await run({ kind: "copy", targetId: "trend" })
    assert.ok(copy?.kind === "draft")
    assert.equal(copy.document.components.length, 3)
    assert.deepEqual(copy.document.queries, current.queries)
    for (const targetId of ["unknown", "rows"]) assert.equal((await run({ ...add, targetId }))?.kind, "question")
})

test("placement does not alter visible references during the full proposal and filter restoration", async () => {
    for (const placement of ["start", "end"]) {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request() {
                const component = { ...current.components[0], id: "additional", chartType: "bar" }
                return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                    candidate: { placement, operations: [{ type: "component.add", component }] } })
            },
        }))
        const [draft] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "新增展示" }), turnOptions)
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document.queries, current.queries)
        assert.equal(draft.document.components.at(placement === "start" ? 0 : -1)?.id, "additional")
    }
})

test("a legal edit that replaces a chart instead of adding one is repaired once, or clarified without a draft", async () => {
    const wrong = { type: "component.update", componentId: "trend", changes: { chartType: "bar" } }
    const extra = { ...current.components[0], id: "bars", chartType: "bar" }
    for (const corrected of [true, false]) {
        let requests = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["bar"] }] }) },
            async request(input) {
                requests++
                assert.doesNotMatch(JSON.stringify(input), /private-guard/)
                if (requests === 2) assert.match(JSON.stringify(input), /"path":\["editPlan"\]/)
                const operation = corrected && requests === 2 ? { type: "component.add", component: extra } : wrong
                return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [operation] } })
            },
        }))
        const [result] = await assistant.turn(assistantInput({ current, datasourceIds: [id], instruction: "再增加一张图" }), turnOptions)
        assert.equal(requests, 2)
        if (corrected) {
            assert.ok(result?.kind === "draft")
            assert.deepEqual(result.document.components, [...current.components, extra])
        } else assert.equal(result?.kind, "question")
    }
})
