import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { correctionFields } from "../../server/ai/schemas/field-correction.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { MAX_WORKSPACE_TOOL_CALLS } from "../../server/ai/workspace-tools.js"
import { rangeLabel } from "../../shared/calendar-days.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const target = { sourceId, tableName: "orders" }
const instruction = "显示今天、昨天、最近7天、最近30天的订单统计"
const field = "created_at"
const ranges = [
    { type: "calendar", unit: "day" }, { type: "calendar", unit: "day", offset: -1 },
    { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 },
] as const
const privateField = "private_date"
const marker = "private-" + randomUUID()
const query = { id: "orders", datasourceId: sourceId, table: target.tableName, fields: ["id"] }
const table = { type: "table", id: "list", queryId: query.id, title: "明细" }
const count = { type: "count", id: "total", queryId: query.id, title: "总数" }
const base = { version: 2, title: "订单", queries: [query], components: [table, count] }
const propose = (candidate: object, mode = "create") =>
    toolCall("propose_workspace", { mode, ...(mode !== "count" && { presentation: "live" }), candidate })

type Options = {
    task?: ReturnType<typeof assistantInput>
    answer?: unknown
    bytes?: number
    reads?: ReturnType<typeof toolCall>[]
}

function fixture(rejected: ReturnType<typeof toolCall>, fixes: Record<string, unknown>, options: Options = {}) {
    const task = options.task ?? assistantInput({ instruction, datasourceIds: [sourceId] })
    const original = structuredClone({ rejected, task })
    const preferences = emptyDatasourcePreferences()
    preferences.aiScope.excluded = [{ name: target.tableName, columns: [privateField] }]
    const sent: string[] = []
    const diagnostics: string[][] = []
    const trace: unknown[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "记录", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async () => ({ preferences, warnings: [], tables: [{ name: target.tableName, columns: [
            { name: "id", type: "INTEGER", nullable: false },
            { name: field, type: "DATETIME" }, { name: "shipped_at", type: "DATETIME" },
            { name: "amount", type: "INTEGER" }, { name: "status", type: "TEXT" }, { name: privateField, type: "DATETIME" },
        ] }] }),
    }, () => ({
        async request(context, { beforeSend, requireCall, tools }) {
            const wire = JSON.stringify(context)
            beforeSend(options.bytes ?? Buffer.byteLength(wire))
            sent.push(wire)
            if (sent.length === 1) {
                const read = task.editor ? toolCall("describe_workspace", {}) : toolCall("describe_dataset", target)
                return options.reads ? { kind: "metadata", calls: [...options.reads, read] } : read
            }
            if (sent.length === 2) return rejected
            assert.equal(sent.length, 3, "no further model calls after a correction")
            assert.equal(requireCall, true)
            assert.deepEqual(Object.keys(tools), ["repair_workspace"])
            const tool = tools.repair_workspace!
            const schema = await asSchema(tool.inputSchema).jsonSchema
            assert.ok(!JSON.stringify([tool.description, schema]).includes(task.instruction))
            assert.ok(!JSON.stringify(schema).includes(marker))
            const slots = Object.entries(schema.properties ?? {})
            const names = Object.keys(fixes).map((_, i) => "fix" + (i + 1))
            assert.deepEqual(slots.map(([name]) => name), names)
            assert.deepEqual(schema.required, names)
            assert.equal(schema.additionalProperties, false)
            const args: Record<string, unknown> = {}
            for (const [name, property] of slots) {
                assert.ok(typeof property === "object" && property.description)
                const path = property.description.split(" · ")[0]!
                assert.ok(Object.hasOwn(fixes, path), "unexpected correction path " + path)
                args[name] = fixes[path]
            }
            return options.answer ?? toolCall("repair_workspace", args)
        },
    }))
    async function run(overrides: Partial<TurnOptions> = {}) {
        try {
            return await assistant.turn(task, {
                ...turnOptions, record: event => trace.push(event),
                onDraftRejected: issues => diagnostics.push(issues.map(issue => issue.path.join("."))),
                onUsage: usage => trace.push(usage), ...overrides,
            })
        } finally {
            assert.deepEqual({ rejected, task }, original)
            const wire = JSON.stringify([sent, trace, diagnostics])
            assert.ok(!wire.includes(marker) && !wire.includes(privateField))
        }
    }
    async function deliver() {
        const blocks = await run()
        const [draft] = blocks
        assert.ok(blocks.length === 1 && draft?.kind === "draft")
        assert.equal(sent.length, 3)
        assert.deepEqual(diagnostics.map(paths => paths.sort()), [Object.keys(fixes).sort()])
        assert.ok(trace.some(event => typeof event === "object" && event && "tool" in event && event.tool === "repair_workspace"))
        assert.partialDeepStrictEqual(trace.at(-1), { requests: 3, repair: "accepted" })
        return draft
    }
    return { deliver, run, sent }
}

test("a four-period proposal repairs only missing projection, time and layout properties, then delivers the live draft", async () => {
    const cards = ranges.map((range, index) => ({ ...count, id: "card" + index, title: rangeLabel(range), period: { field, range }, layout: { width: "quarter" } }))
    const candidate = { ...base, description: marker, queries: [{ ...query, fields: [] }], components: [
        { ...cards[0], period: { range: ranges[0] } }, cards[1],
        { ...cards[2], period: { field, range: { ...ranges[2], count: marker } } }, { ...cards[3], layout: { width: 3 } },
    ] }
    const draft = await fixture(propose(candidate), {
        "queries.0.fields": ["id"], "components.0.period.field": field,
        "components.2.period.range.count": 7, "components.3.layout.width": "quarter",
    }).deliver()
    assert.equal(draft.mode, "create")
    assert.equal(draft.presentation, "live")
    assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...base, description: marker, components: cards }))
})

test("query_dataset repairs an invalid range in place and keeps the other requested periods in order", async () => {
    const step = toolCall("query_dataset", { ...target, mode: "count", title: "订单统计",
        periods: { field, ranges: [ranges[0], ranges[1], { ...ranges[2], count: marker }, ranges[3]] } })
    const draft = await fixture(step, { "periods.ranges.2.count": 7 }).deliver()
    assert.equal(draft.presentation, "live")
    assert.equal(draft.document.queries.length, 1)
    assert.equal(draft.document.queries[0]?.datasourceId, sourceId)
    assert.deepEqual(draft.document.components.map(c => c.type === "count" && c.period), ranges.map(range => ({ field, range })))
})

test("table and chart fixes use their own contracts and preserve valid bindings and appearance", async () => {
    const columns = [{ field: "id", label: "编号", width: 24, pin: "left" }]
    const chart = { type: "chart", id: "chart", title: "订单金额", queryId: query.id, chartType: "bar", xField: "id",
        appearance: { height: 1000, palette: "warm" } }
    const candidate = { ...base, queries: [{ ...query, fields: ["id", "amount"] }], components: [{ ...table, columns }, chart] }
    const draft = await fixture(propose(candidate), {
        "components.0.columns.0.width": 140, "components.1.appearance.height": 300, "components.1.yField": "amount",
    }).deliver()
    assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...candidate, components: [
        { ...table, columns: [{ ...columns[0], width: 140 }] },
        { ...chart, yField: "amount", appearance: { ...chart.appearance, height: 300 } },
    ] }))
})

test("operation and count edits preserve existing filters, other components and the original editor document", async () => {
    const current = workspaceDocumentSchema.parse({ ...base, queries: [{ ...query, filters: [{ field: "status", operator: "eq", value: marker }] }],
        components: [table, { ...count, period: { field, range: ranges[0] } }] })
    const edit = (instruction: string, targetComponentId: string) => assistantInput({ instruction, datasourceIds: [sourceId], current, targetComponentId })
    const operation = { type: "column.width", field: "id", width: 0, componentId: table.id }
    const columns = await fixture(propose({ operations: [operation] }, "operations"), { "operations.0.width": 200 },
        { task: edit("把编号列改成 200 像素", table.id) }).deliver()
    assert.equal(columns.mode, "edit")
    assert.deepEqual(columns.document.queries, current.queries)
    assert.deepEqual(columns.document.components[1], current.components[1])
    assert.partialDeepStrictEqual(columns.document.components[0], { columns: [{ field: "id", width: 200 }] })
    const card = await fixture(propose({ period: { field, range: { ...ranges[1], offset: marker } } }, "count"), { "period.range.offset": -1 },
        { task: edit("只统计昨天", count.id) }).deliver()
    assert.equal(card.mode, "edit")
    assert.deepEqual(card.document.queries, current.queries)
    assert.deepEqual(card.document.components[0], current.components[0])
    assert.partialDeepStrictEqual(card.document.components[1], { period: { field, range: ranges[1] } })
})

test("an invalid count presentation cannot be retried by correcting a nested period", async () => {
    const task = assistantInput({ current: workspaceDocumentSchema.parse(base), targetComponentId: count.id,
        instruction: "只统计昨天", datasourceIds: [sourceId] })
    const step = toolCall("propose_workspace", {
        mode: "count", presentation: "live", candidate: { period: { field, range: { ...ranges[1], offset: marker } } },
    })
    const trial = fixture(step, { "period.range.offset": -1 }, { task })
    await assert.rejects(trial.run(), { reason: "ai_invalid_workspace" })
    assert.equal(trial.sent.length, 2)
})

test("unknown paths, retargeting and invalid constraints never yield a partial correction contract", () => {
    const invalid = { ...count, layout: { width: 4 } }
    for (const candidate of [
        { ...base, components: [{ ...invalid, [marker]: true }] },
        { ...base, components: [{ ...invalid, queryId: null }] },
        { ...base, components: [{ ...invalid, period: { field: 12, range: ranges[0] } }] },
        { ...base, components: [{ ...invalid, filters: [{ field: "id", operator: "eq", value: {} }] }] },
        { ...base, components: [invalid], queries: [{ ...query, datasourceId: marker }] },
        { ...base, components: [invalid], queries: [{ ...query, fields: ["id", 3] }] },
        { ...base, components: Array.from({ length: 17 }, (_, i) => ({ ...invalid, id: "card" + i })) },
    ]) assert.equal(correctionFields("propose_workspace", { mode: "create", candidate }), undefined)
    assert.equal(correctionFields("propose_workspace", { mode: "operations", candidate: {
        operations: [{ type: "column.width", componentId: null, width: 0, field: "id" }],
    } }), undefined)
    assert.equal(correctionFields("query_dataset", { ...target, mode: "count", periods: { field, ranges: [ranges[0], { ...ranges[0], offset: 0 }] } }), undefined)
    assert.equal(correctionFields("propose_sql", { title: 0 }), undefined)
})

test("a shape-valid correction still cannot use a hidden field or a different edit target", async () => {
    const candidate = { ...base, components: [{ ...count, period: { range: ranges[0] } }] }
    const denied = fixture(propose(candidate), { "components.0.period.field": privateField })
    await assert.rejects(denied.run(), { reason: "ai_invalid_workspace" })
    assert.equal(denied.sent.length, 3)
    const task = assistantInput({ current: workspaceDocumentSchema.parse(base), targetComponentId: table.id,
        instruction: "调整当前表格宽度", datasourceIds: [sourceId] })
    const mismatch = fixture(propose({ operations: [{ type: "layout.update", componentId: count.id, width: 3 }] }, "operations"),
        { "operations.0.width": "half" }, { task })
    const [result] = await mismatch.run()
    assert.equal(result?.kind, "question")
    assert.equal(mismatch.sent.length, 3)
})

test("repairing a period cannot confirm an invented filter or replace an existing query condition", async () => {
    const step = toolCall("query_dataset", {
        ...target, mode: "count", periods: { field, ranges: [{ type: "rolling", unit: "day" }] },
        filters: [{ field: "status", operator: "eq", value: marker }],
    })
    const trial = fixture(step, { "periods.ranges.0.count": 7 })
    const [result] = await trial.run()
    assert.ok(result?.kind === "question" && result.text.includes("status"))
    assert.equal(trial.sent.length, 3)
})

const broken = propose({ ...base, components: [{ ...table, layout: { width: marker } }] })
const width = { "components.0.layout.width": "full" }
test("a repair cannot replace the original tool, omit or add properties, or retry a failed fix", async () => {
    for (const answer of [finishDraft("r1"), propose(base), toolCall("repair_workspace", {}),
        toolCall("repair_workspace", { fix1: "half", componentId: count.id }),
        toolCall("repair_workspace", { fix1: "full", filters: [] }), toolCall("repair_workspace", { fix1: 4 })]) {
        const trial = fixture(broken, width, { answer })
        await assert.rejects(trial.run(), { reason: "ai_invalid_workspace" })
        assert.equal(trial.sent.length, 3)
    }
})

test("cancellation, cumulative transport limits and exhausted tool calls stop the correction before dispatch", async () => {
    const stop = new AbortController()
    const cancelled = fixture(broken, width)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    const over = fixture(broken, width, { bytes: 500_000 })
    await assert.rejects(over.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(over.sent.length, 2)
    const reads = Array.from({ length: MAX_WORKSPACE_TOOL_CALLS - 2 }, (_, i) =>
        toolCall("list_datasets", { sourceId, search: target.tableName.slice(0, i + 1) }))
    const exhausted = fixture(broken, width, { reads })
    await assert.rejects(exhausted.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(exhausted.sent.length, 2)
})
