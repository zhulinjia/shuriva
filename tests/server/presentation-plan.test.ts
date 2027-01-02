import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { componentOrder, layoutRoot } from "../../shared/workspace-layout.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { assistantInput, fixturePrepareRead, toolCall, turnOptions, unavailableExplanation } from "../fixtures/assistant-input.js"

const id = randomUUID()
const source = {
    getPublic: () => ({ id, name: "test", engine: "sqlite" as const }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
    describe: async () => ({
        preferences: { ...emptyDatasourcePreferences(), access: { version: 3 as const, tables: [{ name: "data", columns: ["day", "total"].map(readableField) }] } }, warnings: [],
        tables: [{ name: "data", columns: [{ name: "day", type: "DATE" }, { name: "total", type: "INTEGER" }] }],
    }),
}
const current = workspaceDocumentSchema.parse({
    version: 3, title: "统计", queries: [{
        id: "q",
        datasourceId: id,
        table: "data",
        fields: ["day", "total"],
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT day, total FROM data WHERE day = :p0",
        parameters: {"p0":"2026-11-19"},
    }],
    components: [
        { id: "c", title: "趋势", type: "chart", chartType: "line", queryId: "q", xField: "day", yField: "total" },
        { id: "m", title: "指标", type: "metric", queryId: "q", field: "total" },
        { id: "t", title: "明细", type: "table", queryId: "q", columns: [
            { field: "total", label: "总额", width: 90, hint: "private-note" },
        ] },
    ],
})

async function run(actions: object[], document = current) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(input, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(input, options)
            assert.ok(input && typeof input === "object" && "bindings" in input && "queries" in input)
            const { bindings, queries, ...prompt } = input
            assert.deepEqual(bindings, [{
                queryId: "q", sourceId: id, tableName: "data", componentIds: document.components.map(c => c.id),
            }])
            assert.deepEqual(queries, document.queries.map(({ id, datasourceId, sql, parameters, limit }) => ({ id, datasourceId, sql, parameters, limit })))
            assert.doesNotMatch(JSON.stringify(prompt), /private-|2026-11-19|queryId|datasourceId|"sql"|"parameters"|SELECT day/)
            return toolCall("propose_workspace", { operations: actions })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current: document, instruction: "调整展示", datasourceIds: [id] }), turnOptions)
    return result
}

const display = { format: "currency", currency: "CNY", precision: 2, scale: "wan" }
const rename = { type: "component.update", componentId: "c", changes: { title: "每日趋势" } }
const amount = { kind: "formatField", role: "value", targetId: "m", display }

test("legacy plans are rejected alone or with concrete edits", () => {
    const add = { kind: "add", outputs: ["count", "count"] }
    assert.equal(modelOperations.safeParse({ operations: [{ ...add, count: 2 }] }).success, false)
    for (const other of [rename, { type: "layout.patch", nodeId: "m", changes: { weight: 2 } }, { type: "component.update", componentId: "t", changes: { rowDetail: {  } } }]) {
        for (const actions of [[add, other], [other, add]]) {
            assert.equal(modelOperations.safeParse({ operations: actions }).success, false)
        }
    }
})

test("C06–07 one mixed proposal can position a shared-query component and rename an existing component", async () => {
    const card = { id: "n", queryId: "q", type: "count", title: "数量" }
    const operations = [{ type: "component.add", component: card }, { type: "component.update", componentId: "c", changes: { title: rename.changes.title } }]
    let calls = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(raw) {
            calls++
            assert.doesNotMatch(JSON.stringify(raw), /private-note/)
            return toolCall("propose_workspace", { placement: "start", operations })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current, instruction: "顶部新增计数卡，同时把趋势改名为每日趋势", datasourceIds: [id] }), turnOptions)
    assert.equal(calls, 1)
    assert.ok(result?.kind === "draft" && result.mode === "edit")
    assert.deepEqual(result.document, { ...current, components: [card, { ...current.components[0], title: rename.changes.title }, ...current.components.slice(1)] })
})

test("independent column patches on one component preserve unmentioned private properties", async () => {
    const result = await run([
        { type: "component.update", componentId: "t", changes: { columns: [{ field: "day", label: "日期" }] } },
        { type: "component.update", componentId: "t", changes: { columns: [{ field: "total", width: 160 }] } },
    ])
    assert.ok(result?.kind === "draft")
    const table = result.document.components[2]
    assert.ok(table?.type === "table")
    assert.deepEqual(table.columns, [
        { field: "total", label: "总额", width: 160, hint: "private-note" },
        { field: "day", label: "日期" },
    ])
})

test("one atomic presentation plan handles shared queries, titles, weight and ordering", async () => {
    const actions = [rename,
        { type: "component.update", componentId: "t", changes: { columns: [{ field: "total", width: 150 }] } },
        { type: "layout.patch", nodeId: "c", changes: { weight: 2 } }, { type: "layout.move", nodeId: "m", parentId: "root", beforeId: "c" }]
    const result = await run(actions)
    assert.ok(result?.kind === "draft" && result.document.version === 3,JSON.stringify(result))
    assert.deepEqual(result.document.queries, current.queries)
    const [chart, metric, table] = result.document.components
    assert.ok(metric?.type === "metric" && chart?.type === "chart" && table?.type === "table")
    assert.deepEqual(chart, { ...current.components[0], title: "每日趋势" })
    assert.deepEqual(result.document.layout?.children.map(c => c.type === "component" && c.componentId), ["m", "c", "t"])
    assert.equal(result.document.layout?.children[1]?.weight, 2)
    assert.deepEqual(metric, { ...current.components[1] })
    assert.deepEqual(table.columns, [{ field: "total", label: "总额", hint: "private-note", width: 150 }])
    assert.equal((await run(actions, result.document))?.kind, "text")
})

test("a bad target cannot apply another valid action from the same plan", async () => {
    const conflict = await run([rename, { type: "layout.move", nodeId: "c", parentId: "root", position: "after", anchorId: "m" },
        { type: "layout.move", nodeId: "m", parentId: "root", position: "after", anchorId: "c" }])
    assert.equal(conflict?.kind, "question")
    for (const bad of [{ ...amount, field: "missing" }, { ...amount, role: "x" }, { ...amount, targetId: "t" },
        { type: "layout.move", nodeId: "m", parentId: "root", position: "after" }, { type: "layout.patch", nodeId: "missing", changes: { weight: 2 } }]) {
        assert.equal((await run([rename, bad]))?.kind, "question")
    }
})

test("reusing an authorized chart and changing an unrelated column width needs no regenerated query", async () => {
    const result = await run([{ type: "component.add", deriveFrom:"c", component: { ...current.components[0],id:"bar",chartType:"bar" } },
        { type: "component.update", componentId: "t", changes: { columns: [{ field: "total", width: 160 }] } }])
    assert.ok(result?.kind === "draft" && result.document.version === 3)
    assert.deepEqual(result.document.queries, current.queries)
    const table = result.document.components.find(component=>component.id==="t")
    assert.ok(table?.type === "table" && table.columns?.[0]?.width === 160)
    assert.equal(result.document.components.length, 4)
    assert.deepEqual(result.document.components[0], current.components[0])
})

test("adding and replacing views executes each explicit action regardless of existing chart types", async () => {
    const change = { type: "component.update", componentId: "c", changes: { chartType: "bar" } }
    const name = { ...rename, componentId: "t" }
    for (const chartType of ["line", "bar"]) {
        const add = { type: "component.add", deriveFrom:"c", component:{ ...current.components[0], id:"another", chartType } }
        for (const actions of [[add, change], [change, add], [name, add, change], [change, name, add]]) {
            const result = await run(actions)
            assert.ok(result?.kind === "draft")
            const charts = result.document.components.filter(c => c.type === "chart")
            assert.deepEqual(charts.map(c => c.chartType), ["bar", chartType])
        }
    }
    const both = await run([name, { type:"component.add", deriveFrom:"c",component:{...current.components[0],id:"added",chartType:"bar"} }])
    assert.ok(both?.kind === "draft" && both.document.version === 3)
    assert.equal((await run([change], both.document))?.kind, "draft")
    const bar = both.document.components.find((c) => c.type === "chart" && c.chartType === "bar")
    assert.ok(bar)
    assert.equal((await run([name, { type:"component.add", deriveFrom:"c",component:{...current.components[0],id:"additional",chartType:"bar"} },
        { ...change, componentId: bar.id, changes: {chartType: "line"} }], both.document))?.kind, "draft")
    assert.equal((await run([name, change]))?.kind, "draft")
})

test("replaying placement followed by a second view does not move the original past its new sibling", async () => {
    const actions = (id:string)=>[{ type: "layout.move", nodeId: "c", parentId: "root", beforeId: "t" },
        { type: "component.add", deriveFrom:"c",beforeId:"t", component:{ ...current.components[0],id, chartType: "bar" } }]
    const first = await run(actions("second"))
    assert.ok(first?.kind === "draft" && first.document.version === 3)
    assert.deepEqual(componentOrder(layoutRoot(first.document)).map(id => first.document.components.find(c => c.id === id)?.type), ["metric", "chart", "chart", "table"])
    const second = await run(actions("third"), first.document)
    assert.ok(second?.kind === "draft")
    assert.equal(second.document.components.filter(c => c.type === "chart").length, 3)
    for (const position of ["start", "end", "after"]) {
        const place = { type: "layout.move", nodeId: "t", parentId: "root", position, ...(position === "after" && { anchorId: "c" }) }
        assert.equal((await run([place, { type: "component.derive", componentId: "c", chartType: "bar", position }]))?.kind, "question")
    }
})

test("ambiguous or unsupported requests, contradictory writes and malformed retries cannot save or claim success", async () => {
    for (const actions of [[{ kind: "clarify", question: "哪个指标？" }], [rename, { ...rename, changes:{ title: "别的" } }],
        [{ kind: "add", count: 1 }], [{ kind: "update" }], [{ kind: "update", targetId: "c" }],
        [{ kind: "add", count: 3, outputs: ["metric", "line"] }], [{ kind: "unknown" }]]) {
        assert.equal((await run(actions))?.kind, "question")
    }
    assert.equal((await run([{ kind: "unsupported", reason: "暂不支持多系列对比。" }]))?.kind, "question")
    let plans = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() { return toolCall("propose_workspace", { operations: [++plans === 1 ? { kind: "unknown" } : rename] }) },
    }))
    const input = assistantInput({ current, instruction: "修改标题", datasourceIds: [id] })
    assert.equal((await assistant.turn(input, turnOptions))[0]?.kind, "draft")
    assert.equal(plans, 2)
    const missing = new WorkspaceAssistant(source, () => ({
        async request() { return { kind: "finish", blocks: [{ kind: "text", text: "已添加" }] } },
    }))
    const response = await missing.turn(input, turnOptions)
    assert.ok(response.every(block => block.kind !== "draft"))
    let attempts = 0
    const broken = new WorkspaceAssistant(source, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(context, options)
            attempts++
            return {}
        },
    }))
    const blocked = await broken.turn(input, turnOptions)
    assert.equal(blocked.length, 1)
    assert.partialDeepStrictEqual(blocked[0], { kind: "question", blocked: "no_progress" })
    assert.equal(attempts, 1 + defaultAssistantLimits.stallLimit)
})

test("a planned addition on an existing query ends at the first accepted proposal even without live presentation", async () => {
    const count = { id: "n", queryId: "q", type: "count", title: "匹配总数" }
    let calls = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            calls++
            if (calls === 1) return toolCall("describe_workspace", {})
            return toolCall("propose_workspace", { operations: [{ type: "component.add", component: { ...count, id: calls === 2 ? "n" : "other" } }] })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current, instruction: "沿用这张表的查询再加个计数卡", datasourceIds: [id] }), turnOptions)
    assert.equal(calls, 2)
    assert.ok(result?.kind === "draft" && result.mode === "edit")
    assert.deepEqual(result.document, { ...current, components: [...current.components, count] })
})
