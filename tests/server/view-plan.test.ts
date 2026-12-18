import { redactFilters, replayPageDefaults, restoreFilters } from "../../server/ai/workspace-filter-values.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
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
const current = workspaceDocumentSchema.parse({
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
test("record titles survive replanning without renaming the table or disclosing private settings", async () => {
    const rows = { ...current.components[1], recordView: { kind: "cards", titleField: "day" },
        panel: { id: "summary", title: "概览", mode: "group", text: "private-note" } }
    const view = { kind: "list", titleField: "day" }
    const document = workspaceDocumentSchema.parse({ ...current, components: [rows] })
    let plans = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            const prompt = input as { components: { recordView?: object }[]; invalidPlan?: string }
            assert.deepEqual(prompt.components[0]?.recordView, rows.recordView)
            assert.doesNotMatch(JSON.stringify(prompt), /private-guard|private-note/)
            const change = { kind: "update", targetId: "rows", aspect: "recordView" }
            if (!plans++) return toolCall("plan_workspace", { actions: [change, { kind: "rename", targetId: "rows", title: "日期" }] })
            assert.equal(prompt.invalidPlan, "record_title")
            return toolCall("plan_workspace", { actions: [change] })
        },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                { type: "component.update", componentId: "rows", changes: { recordView: view } },
            ] } })
        },
    }))
    const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction: "改成列表，标题沿用日期" }), turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document.components, [{ ...rows, recordView: view }])
    assert.equal(plans, 2)
})

test("a retry cannot silently replace a requested record view with a table rename", async () => {
    const document = workspaceDocumentSchema.parse({ ...current, components: [
        { ...current.components[1], recordView: { kind: "cards", titleField: "day" } },
    ] })
    const rename = { kind: "rename", targetId: "rows", title: "day" }
    for (const initial of [[rename], [rename, { kind: "update", targetId: "rows", aspect: "recordView" }]]) {
        let tries = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit() { return toolCall("plan_workspace", { actions: tries++ ? [rename] : initial }) },
            async request() { throw Error("Ambiguous titles cannot produce a draft") },
        }))
        const [block] = await assistant.turn(assistantInput({ current: document, datasourceIds: [id], instruction: "改成列表，标题用 day" }), turnOptions)
        assert.equal(block?.kind, "question")
    }
})

test("a row detail is compiled from the authorized primary key and preserves the table constraints", async () => {
    const data = { ...source, describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "data", columns: [{ name: "day", type: "TEXT", primaryKeyPosition: 1 }, { name: "total", type: "INTEGER" }] }],
    }) }
    const assistant = new WorkspaceAssistant(data, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "addRowDetail", targetId: "rows" }] }) },
        async request() { throw Error("No extra column selection is needed") },
    }))
    const input = assistantInput({ current, datasourceIds: [id], instruction: "查看明细的选中行" })
    const [block] = await assistant.turn(input, turnOptions)
    assert.ok(block?.kind === "draft" && block.document.version === 2)
    assert.deepEqual(block.document.queries, current.queries)
    const detail = block.document.components.at(-1)
    assert.ok(detail?.type === "detail")
    assert.deepEqual(detail.rowFrom, { componentId: "rows", keyField: "day" })
    assert.equal(detail.queryId, "daily")
    const [denied] = await new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "addRowDetail", targetId: "rows" }] }) },
        async request() { throw Error("Missing primary key") },
    })).turn(input, turnOptions)
    assert.ok(denied?.kind === "question" && denied.text.includes("主键"))
    const mixed = await new WorkspaceAssistant(data, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [
            { kind: "addView", chartType: "bar", targetId: "rows" }, { kind: "addRowDetail", targetId: "rows" },
        ] }) },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations: [
                { type: "component.add", component: { ...current.components[0], id: "bars", chartType: "bar", title: "柱状图" } },
            ] } })
        },
    })).turn({ ...input, instruction: "为明细添加选中行详情，并在表格下方新增柱状图" }, turnOptions)
    const combined = mixed[0]
    assert.ok(combined?.kind === "draft" && combined.document.version === 2)
    assert.deepEqual(combined.document.queries, current.queries)
    const drawer = combined.document.components.find(c => c.type === "detail")
    assert.deepEqual(drawer?.rowFrom, detail.rowFrom)
    assert.ok(combined.document.components.some(c => c.id === "bars" && c.type === "chart" && c.chartType === "bar"))
})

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
    for (const action of [add, { ...add, kind: "changeView" }, { kind: "update", targetId: "trend", aspect: "query", queryChanges: { filters: true } }]) {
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
    assert.equal((await run({ ...add, targetId: "unknown" }))?.kind, "question")
    assert.equal((await run({ ...add, kind: "changeView", targetId: "rows" }))?.kind, "question")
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

test("adding a chart and removing the original keeps the protected page default on the same query", async () => {
    const filter = { id: "selected", label: "日期", field: "day", operator: "eq", valueType: "text", defaultValue: "private-guard" }
    const filtered = workspaceDocumentSchema.parse({ ...current, components: [
        { ...current.components[0], pageFilters: [filter] }, current.components[1],
    ] })
    const added = await run(add, filtered)
    assert.ok(added?.kind === "draft")
    assert.equal(added.document.components.filter(c => "pageFilters" in c && c.pageFilters?.[0]?.defaultValue === filter.defaultValue).length, 2)
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "remove", targetId: "trend" }] }) },
        async request() {
            return toolCall("propose_workspace", { mode: "operations", presentation: "live",
                candidate: { operations: [{ type: "component.remove", componentId: "trend" }] } })
        },
    }))
    const [removed] = await assistant.turn(assistantInput({
        current: added.document, datasourceIds: [id], instruction: "移除原折线图，保留新的柱状图",
    }), turnOptions)
    assert.ok(removed?.kind === "draft")
    assert.equal(removed.document.components.filter(c => "pageFilters" in c && c.pageFilters?.[0]?.defaultValue === filter.defaultValue).length, 1)
})

test("verified simultaneous removal and chart duplication never rebind a shared default", () => {
    const original = { ...current.components[0]!, pageFilters: [
        { id: "control", field: "day", valueType: "text", operator: "eq", label: "日期", defaultValue: "private-guard" },
    ] }
    const before = workspaceDocumentSchema.parse({ ...current, components: [original, { ...original, id: "other" }] })
    const redacted = redactFilters(before)
    const doc = redacted.current!
    assert.equal(doc.version, 2)
    const chart = doc.components[1]!
    assert.equal(chart.type, "chart")
    const next = { ...doc, components: [chart, { ...chart, id: "copy" }] }
    const restored = restoreFilters(next, replayPageDefaults(redacted, next))
    const copy = restored.components[1]!
    assert.equal(copy.type, "chart")
    assert.equal(copy.pageFilters?.[0]?.defaultValue, "private-guard")
    const moved = structuredClone(next)
    moved.components[1]!.pageFilters![0]!.field = "total"
    assert.throws(() => restoreFilters(moved, replayPageDefaults(redacted, moved)))
})
