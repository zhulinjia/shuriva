import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { tableColumnFormats } from "../../shared/schemas/workspace-blocks/table-format.js"
import { valueFormatSchema } from "../../shared/schemas/workspace-blocks/value-format.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { compilePresentation } from "../../server/workspaces/editing/presentation-plan.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { assistantInput, fixturePrepareRead, toolCall, turnOptions } from "../fixtures/assistant-input.js"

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
    version: 2, title: "统计", queries: [{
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
            { field: "total", label: "总额", width: 90, hint: "private-note", format: "percent", scale: "percent" },
        ] },
    ],
})

async function run(actions: object[], document = current) {
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(input) {
            assert.ok(input && typeof input === "object" && "bindings" in input && "queries" in input)
            const { bindings, queries, ...prompt } = input
            assert.deepEqual(bindings, [{
                queryId: "q", sourceId: id, tableName: "data", componentIds: document.components.map(c => c.id),
            }])
            assert.deepEqual(queries, document.queries.map(({ id, datasourceId, sql, parameters, limit }) => ({ id, datasourceId, sql, parameters, limit })))
            assert.doesNotMatch(JSON.stringify(prompt), /private-|2026-11-19|queryId|datasourceId|"sql"|"parameters"|SELECT day/)
            return toolCall("plan_workspace", { actions })
        },
        async request() { throw Error("The provider cannot replan explicit presentation actions") },
    }))
    const [result] = await assistant.turn(assistantInput({ current: document, instruction: "调整展示", datasourceIds: [id] }), turnOptions)
    return result
}

const display = { format: "currency", currency: "CNY", precision: 2, scale: "wan" }
const rename = { kind: "rename", targetId: "c", title: "每日趋势" }
const amount = { kind: "formatField", role: "value", targetId: "m", display }
const column = { kind: "formatField", role: "column", targetId: "t", field: "day" }

test("table format plans, direct operations and column patches share the published formats", () => {
    for (const contract of ["plan.formatField", "operation.column.format"]) {
        const tools = new WorkspaceTools({ signal: new AbortController().signal, sources: [], getDataset: () => undefined })
        const help = tools.run("list_workspace_capabilities", { contract })
        assert.ok(help.ok && JSON.stringify(help.data).includes(JSON.stringify(tableColumnFormats)))
    }
    for (const format of tableColumnFormats) {
        const display = { format }
        const plan = editPlanSchema.parse({ actions: [{ ...column, display }] })
        const proposal = compilePresentation(current, plan)
        assert.ok(proposal?.kind === "call", format)
        const direct = { type: "column.format", componentId: "t", field: "day", display }
        assert.deepEqual(proposal.args.candidate.operations, [direct])
        const edited = prepareWorkspaceEdit(current, proposal.args.candidate)
        const patch = { type: "table.columns", componentId: "t", columns: [{ field: "day", format }] }
        assert.ok(edited && workspaceDocumentSchema.safeParse(edited.document).success, format)
        assert.deepEqual(edited.document, prepareWorkspaceEdit(current, { operations: [patch] })?.document)
        for (const role of ["value", "series", "x"]) {
            const action = { ...column, role, display }
            assert.equal(editPlanSchema.safeParse({ actions: [action] }).success, valueFormatSchema.safeParse(display).success)
        }
    }
})

test("table-specific plans replace stale options but preserve the query and unrelated column settings", async () => {
    const stamp = { format: "datetimeMinute", timeZone: "Asia/Shanghai" }
    const progress = { format: "progress", precision: 2 }
    const result = await run([{ ...column, display: stamp }, { ...column, field: "total", display: progress }])
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document.queries, current.queries)
    const table = result.document.components[2]
    assert.ok(table?.type === "table")
    assert.deepEqual(table.columns, [
        { field: "total", label: "总额", width: 90, hint: "private-note", ...progress },
        { field: "day", ...stamp },
    ])
})

test("format-only edits reject unrelated payloads, existing mappings and incompatible aggregates", () => {
    const edit = (display: object, document = current) => prepareWorkspaceEdit(document, {
        operations: [{ type: "column.format", componentId: "t", field: "day", display }],
    })
    for (const extra of [{ timeZone: "UTC" }, { scale: "cents" }, { precision: 1 }, { rules: [] }, { dictionary: [] },
        { displayPlan: {} }, { script: "private" }]) {
        const display = { format: "badge", ...extra }
        assert.equal(editPlanSchema.safeParse({ actions: [{ ...column, display }] }).success, false)
        assert.equal(edit(display), undefined)
    }
    const document = structuredClone(current)
    const table = document.components[2]
    assert.ok(table?.type === "table" && table.columns)
    table.columns.push({ field: "day", dictionary: [{ value: "private", label: "private" }] })
    assert.equal(edit({ format: "badge" }, document), undefined)
    table.columns[1] = { field: "day", rules: [{ when: [{ operator: "isEmpty" }], color: "red" }],
        displayPlan: { version: 1, rules: [{ id: "private-rule", when: { op: "text.eq", input: { op: "cell" }, expected: "private" },
            then: { op: "literal", value: "private-label" } }] } }
    const updated = edit({ format: "badge" }, document)?.document.components[2]
    assert.ok(updated?.type === "table")
    assert.deepEqual(updated.columns?.[1], { ...table.columns[1], format: "badge" })
    const grouped = structuredClone(current)
    grouped.queries[0]!.annotations = { dimensions: ["day"] }
    assert.equal(edit({ format: "maskedPhone" }, grouped), undefined)
})

test("one atomic presentation plan handles shared queries, titles, formatting, width and ordering", async () => {
    const actions = [rename, amount, { ...amount, targetId: "c" }, { ...amount, targetId: "t", role: "column", field: "total" },
        { kind: "columnWidth", targetId: "t", field: "total", width: 150 },
        { kind: "resize", targetId: "c", width: "half" }, { kind: "place", targetId: "m", position: "before", anchorId: "c" }]
    const result = await run(actions)
    assert.ok(result?.kind === "draft" && result.document.version === 2)
    assert.deepEqual(result.document.queries, current.queries)
    const [metric, chart, table] = result.document.components
    assert.ok(metric?.type === "metric" && chart?.type === "chart" && table?.type === "table")
    assert.deepEqual(chart, { ...current.components[0], title: "每日趋势", valueFormat: display, layout: { width: "half" } })
    assert.deepEqual(metric, { ...current.components[1], valueFormat: display })
    assert.deepEqual(table.columns, [{ ...display, field: "total", label: "总额", hint: "private-note", width: 150 }])
    assert.equal((await run(actions, result.document))?.kind, "text")
})

test("a bad target cannot apply another valid action from the same plan", async () => {
    const conflict = await run([rename, { kind: "place", targetId: "c", position: "after", anchorId: "m" },
        { kind: "place", targetId: "m", position: "after", anchorId: "c" }])
    assert.equal(conflict?.kind, "question")
    for (const bad of [{ ...amount, field: "missing" }, { ...amount, role: "x" }, { ...amount, targetId: "t" },
        { kind: "place", targetId: "m", position: "after" }, { kind: "resize", targetId: "missing", width: "half" }]) {
        assert.equal((await run([rename, bad]))?.kind, "question")
    }
})

test("reusing an authorized chart and changing an unrelated column width needs no regenerated query", async () => {
    const result = await run([{ kind: "addView", targetId: "c", chartType: "bar" },
        { kind: "columnWidth", targetId: "t", field: "total", width: 160 }])
    assert.ok(result?.kind === "draft" && result.document.version === 2)
    assert.deepEqual(result.document.queries, current.queries)
    const table = result.document.components.at(-1)
    assert.ok(table?.type === "table" && table.columns?.[0]?.width === 160)
    assert.equal(result.document.components.length, 4)
    assert.deepEqual(result.document.components[0], current.components[0])
})

test("adding and replacing views executes each explicit action regardless of existing chart types", async () => {
    const change = { kind: "changeView", targetId: "c", chartType: "bar" }
    const name = { ...rename, targetId: "t" }
    for (const chartType of ["line", "bar"]) {
        const add = { kind: "addView", targetId: "c", chartType }
        for (const actions of [[add, change], [change, add], [name, add, change], [change, name, add]]) {
            const result = await run(actions)
            assert.ok(result?.kind === "draft")
            const charts = result.document.components.filter(c => c.type === "chart")
            assert.deepEqual(charts.map(c => c.chartType), ["bar", chartType])
        }
    }
    const both = await run([name, { ...change, kind: "addView" }])
    assert.ok(both?.kind === "draft" && both.document.version === 2)
    assert.equal((await run([change], both.document))?.kind, "draft")
    const bar = both.document.components.find((c) => c.type === "chart" && c.chartType === "bar")
    assert.ok(bar)
    assert.equal((await run([name, { ...change, kind: "addView" },
        { ...change, targetId: bar.id, chartType: "line" }], both.document))?.kind, "draft")
    assert.equal((await run([name, change]))?.kind, "draft")
})

test("replaying placement followed by a second view does not move the original past its new sibling", async () => {
    const actions = [{ kind: "place", targetId: "c", position: "before", anchorId: "t" },
        { kind: "addView", targetId: "c", chartType: "bar" }]
    const first = await run(actions)
    assert.ok(first?.kind === "draft" && first.document.version === 2)
    assert.deepEqual(first.document.components.map((c) => c.type), ["metric", "chart", "chart", "table"])
    const second = await run(actions, first.document)
    assert.ok(second?.kind === "draft")
    assert.equal(second.document.components.filter(c => c.type === "chart").length, 3)
    for (const position of ["start", "end", "after"]) {
        const place = { kind: "place", position, targetId: "t", ...(position === "after" && { anchorId: "c" }) }
        assert.equal((await run([place, { kind: "addView", targetId: "c", chartType: "bar", position }]))?.kind, "question")
    }
})

test("ambiguous or unsupported requests, contradictory writes and malformed retries cannot save or claim success", async () => {
    for (const actions of [[{ kind: "clarify", question: "哪个指标？" }], [rename, { ...rename, title: "别的" }],
        [{ kind: "add", count: 1 }], [{ kind: "update" }], [{ kind: "update", targetId: "c" }],
        [{ kind: "add", count: 3, outputs: ["metric", "line"] }], [{ kind: "unknown" }]]) {
        assert.equal((await run(actions))?.kind, "question")
    }
    assert.equal((await run([{ kind: "unsupported", reason: "暂不支持多系列对比。" }]))?.kind, "text")
    let plans = 0
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [++plans === 1 ? { kind: "unknown" } : rename] }) },
        async request() { throw Error("unexpected execution") },
    }))
    const input = assistantInput({ current, instruction: "修改标题", datasourceIds: [id] })
    assert.equal((await assistant.turn(input, turnOptions))[0]?.kind, "draft")
    assert.equal(plans, 2)
    const missing = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["metric"] }] }) },
        async request() { return { kind: "finish", blocks: [{ kind: "text", text: "已添加" }] } },
    }))
    assert.equal((await missing.turn(input, turnOptions))[0]?.kind, "question")
    let attempts = 0
    const broken = new WorkspaceAssistant(source, () => ({
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["metric"] }] }) },
        async request() { attempts++; return {} },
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
        async planEdit() { return toolCall("plan_workspace", { actions: [{ kind: "add", outputs: ["count"] }] }) },
        async request() {
            calls++
            if (calls === 1) return toolCall("describe_workspace", {})
            return toolCall("propose_workspace", { mode: "operations",
                candidate: { operations: [{ type: "component.add", component: { ...count, id: calls === 2 ? "n" : "other" } }] } })
        },
    }))
    const [result] = await assistant.turn(assistantInput({ current, instruction: "沿用这张表的查询再加个计数卡", datasourceIds: [id] }), turnOptions)
    assert.equal(calls, 2)
    assert.ok(result?.kind === "draft" && result.mode === "edit")
    assert.deepEqual(result.document, { ...current, components: [...current.components, count] })
})
