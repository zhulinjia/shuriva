import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { rangeLabel } from "../../shared/calendar-days.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { fixturePrepareRead, fixtureAccess, assertClarification, assistantInput, finishDraft, toolCall, turnOptions , proposalDocument } from "../fixtures/assistant-input.js"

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
const query = { id: "orders", datasourceId: sourceId, sql: "SELECT id FROM orders" }
const table = { type: "table", id: "list", queryId: query.id, title: "明细" }
const count = { type: "count", id: "total", queryId: query.id, title: "总数" }
const base = { version: 3, title: "订单", queries: [query], components: [table, count] }
const stored = { ...query, operation: queryOperation, table: target.tableName, fields: ["id"] }
const saved = { ...base, queries:[stored] }
const propose = (candidate: object, mode = "create") =>
    toolCall("propose_workspace", mode === "count" ? { operations: [{ type: "component.update", componentId: count.id, changes: candidate }] } : mode === "operations" ? candidate : { [mode]: proposalDocument(candidate) })

type Options = {
    task?: ReturnType<typeof assistantInput>
    answer?: unknown
    bytes?: number
    toolCalls?: number
    reads?: ReturnType<typeof toolCall>[]
    askAt?: 3 | 4
    retryFix?: boolean
}

function fixture(rejected: ReturnType<typeof toolCall>, fixes: Record<string, unknown>, options: Options = {}) {
    const task = options.task ?? assistantInput({ instruction, datasourceIds: [sourceId] })
    const original = structuredClone({ rejected, task })
    const preferences = emptyDatasourcePreferences()
    preferences.access = fixtureAccess({orders:["id",field,"shipped_at","amount","status"]})
    const sent: string[] = []
    const diagnostics: string[][] = []
    const trace: unknown[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "记录", engine: "sqlite" }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async () => ({ preferences, warnings: [], tables: [{ name: target.tableName, columns: [
            { name: "id", type: "INTEGER", nullable: false },
            { name: field, type: "DATETIME" }, { name: "shipped_at", type: "DATETIME" },
            { name: "amount", type: "INTEGER" }, { name: "status", type: "TEXT" }, { name: privateField, type: "DATETIME" },
        ] }] }),
    }, () => ({
        async request(context, { beforeSend, tools }) {
            const wire = JSON.stringify(context)
            beforeSend(options.bytes ?? Buffer.byteLength(wire))
            sent.push(wire)
            if (sent.length === 1) {
                const read = task.editor ? toolCall("describe_workspace", {}) : toolCall("describe_dataset", target)
                return options.reads ? { kind: "metadata", calls: [...options.reads, read] } : read
            }
            if (sent.length === 2) return rejected
            if (!Object.keys(tools).length) {
                assert.ok(options.toolCalls && sent.length === 3)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "可用次数已用完，布局权重没有通过检查。" }] }
            }
            if (sent.length === options.askAt) {
                assert.ok(!tools.replan && tools.propose_workspace)
                assert.ok(context && typeof context === "object" && "validation" in context)
                return { kind: "finish", blocks: [{ kind: "question", text: "按哪个时间字段统计？", options: [] }] }
            }
            const retrying = sent.length === 4 && options.retryFix
            if (!retrying) assert.equal(sent.length, 3, "unexpected further model call")
            assert.ok(context && typeof context === "object" && "correction" in context)
            assert.ok(!tools.replan && tools.repair_proposal && tools.describe_dataset && tools.propose_workspace)
            const schema = await asSchema(tools.repair_proposal.inputSchema).jsonSchema
            assert.ok(!JSON.stringify(schema).includes(marker))
            assert.deepEqual(schema.required, ["revision", "edits"])
            assert.equal(schema.additionalProperties, false)
            assert.ok("editable" in context && Array.isArray(context.editable) && "revision" in context)
            const edits = context.editable.map((path: (string | number)[]) => {
                const key = path.slice(1).join(".")
                assert.ok(Object.hasOwn(fixes, key), "unexpected correction path " + key)
                return { op: "set", path, value: fixes[key] }
            })
            if (retrying) {
                assert.ok("validation" in context && Array.isArray(context.validation))
                assert.ok(context.validation.length >= 2)
            } else if (options.answer) return options.answer
            return toolCall("repair_proposal", { revision: context.revision, edits })
        },
    }), { limits: { ...defaultAssistantLimits, toolCalls: options.toolCalls ?? null } })
    async function run(overrides: Partial<TurnOptions> = {}) {
        try {
            return await assistant.turn(task, {
                ...turnOptions, record: event => trace.push(event),
                onDraftRejected: issues => diagnostics.push(issues.map(issue => issue.path.join("."))),
                onUsage: usage => trace.push(usage), ...overrides,
            })
        } finally {
            assert.deepEqual({ rejected, task }, original)
            const sqlParameter = task.editor?.document.queries.some(q => q.parameters?.state === marker)
            assert.equal(JSON.stringify(sent).includes(marker), !!sqlParameter)
            assert.ok(!JSON.stringify([trace, diagnostics]).includes(marker))
            assert.ok(!JSON.stringify([sent, trace, diagnostics]).includes(privateField))
        }
    }
    async function deliver() {
        const blocks = await run()
        const [draft] = blocks
        assert.ok(blocks.length === 1 && draft?.kind === "draft")
        assert.equal(sent.length, 3)
        assert.deepEqual(diagnostics.map(paths => paths.sort()), [Object.keys(fixes).sort()])
        assert.ok(trace.some(event => typeof event === "object" && event && "tool" in event && event.tool === "repair_proposal"))
        assert.partialDeepStrictEqual(trace.at(-1), { requests: 3, repair: "accepted" })
        return draft
    }
    return { deliver, run, sent }
}

test("a four-period proposal repairs only missing time and layout properties, then delivers the live draft", async () => {
    const cards = ranges.map((range, index) => ({ ...count, id: "card" + index, title: rangeLabel(range), period: { field, range } }))
    const layout = { id: "root", type: "container", direction: "horizontal",
        children: cards.map(c => ({ type: "component", componentId: c.id, weight: 1 })) }
    const candidate = { ...base, description: marker, components: [
        { ...cards[0], period: { range: ranges[0] } }, cards[1],
        { ...cards[2], period: { field, range: { ...ranges[2], count: marker } } }, cards[3],
    ], layout: { ...layout, children: layout.children.map((c, i) => i === 3 ? { ...c, weight: marker } : c) } }
    const draft = await fixture(propose(candidate), {
        "components.0.period.field": field,
        "components.2.period.range.count": 7, "layout.children.3.weight": 1,
    }).deliver()
    assert.equal(draft.mode, "create")
    assert.equal(draft.presentation, undefined)
    assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...saved, description: marker, components: cards, layout }))
})

test("table and chart fixes use their own contracts and preserve valid bindings and appearance", async () => {
    const columns = [{ field: "id", label: "编号", width: 24, pin: "left" }]
    const chart = { type: "chart", id: "chart", title: "订单金额", queryId: query.id, chartType: "bar", xField: "id",
        appearance: { height: 1000, palette: "warm" } }
    const candidate = { ...base, queries: [{ ...query, sql: "SELECT id, amount FROM orders" }], components: [{ ...table, columns }, chart] }
    const draft = await fixture(propose(candidate), {
        "components.0.columns.0.width": 140, "components.1.appearance.height": 300, "components.1.yField": "amount",
    }, { task: assistantInput({ instruction: "显示编号列表和订单金额柱状图", datasourceIds: [sourceId] }) }).deliver()
    assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...candidate, queries: [{...stored, ...candidate.queries[0], fields:["id","amount"]}], components: [
        { ...table, columns: [{ ...columns[0], width: 140 }] },
        { ...chart, yField: "amount", appearance: { ...chart.appearance, height: 300 } },
    ] }))
})

test("operation and count edits preserve existing filters, other components and the original editor document", async () => {
    const current = workspaceDocumentSchema.parse({ ...saved, queries: [{ ...stored, sql: "SELECT id FROM orders WHERE status = :state", parameters:{ state:marker } }],
        components: [table, { ...count, period: { field, range: ranges[0] } }] })
    const edit = (instruction: string, targetComponentId: string) => assistantInput({ instruction, datasourceIds: [sourceId], current, targetComponentId })
    const operation = { type: "component.update", changes: { columns: [{ field: "id", width: 0 }] }, componentId: table.id }
    const columns = await fixture(propose({ operations: [operation] }, "operations"), { "operations.0.changes.columns.0.width": 200 },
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
    const task = assistantInput({ current: workspaceDocumentSchema.parse(saved), targetComponentId: count.id,
        instruction: "只统计昨天", datasourceIds: [sourceId] })
    const step = toolCall("propose_workspace", {
        mode: "count", presentation: "live", candidate: { period: { field, range: { ...ranges[1], offset: marker } } },
    })
    const trial = fixture(step, { "period.range.offset": -1 }, { task, askAt: 3 })
    assertClarification(await trial.run())
    assert.equal(trial.sent.length, 3)
})

test("protected paths cannot be patched even alongside a valid change", () => {
    const active = new ProposalStore()
    const paths = [
        ["candidate", "queries", 0, "datasourceId"], ["candidate", "components", 1, "queryId"],
        ["candidate", "*"], ["candidate", "__proto__"], ["candidate", "components", 0, "filters"],
    ]
    const allowed = ["candidate", "title"]
    active.reject({kind:"call",tool:"propose_workspace",args:{ mode: "create", candidate: base }}, [...paths, allowed].map(path => ({code:"invalid_type",path,reason:"test"})))
    assert.deepEqual(active.context()?.editable, [allowed])
    for (const path of paths) {
        assert.throws(() => active.apply({revision:1, edits:[{op:"set",path:allowed,value:"ok"},{op:"set",path,value:"other"}]}))
    }
    assert.deepEqual(active.active?.original, toolCall("propose_workspace", { mode: "create", candidate: base }))
    assert.throws(() => active.apply({revision:2,edits:[{op:"remove",path:allowed}]}))
    assert.throws(() => active.apply({revision:1,edits:[{op:"remove",path:allowed},{op:"set",path:allowed,value:"other"}]}))
})

test("a shape-valid correction still cannot use a hidden field or a different edit target", async () => {
    const candidate = { ...base, components: [{ ...count, period: { range: ranges[0] } }] }
    const denied = fixture(propose(candidate), { "components.0.period.field": privateField }, { askAt: 4 })
    assertClarification(await denied.run())
    assert.equal(denied.sent.length, 4)
    const task = assistantInput({ current: workspaceDocumentSchema.parse(saved), targetComponentId: table.id,
        instruction: "调整当前表格的布局权重", datasourceIds: [sourceId] })
    const mismatch = fixture(propose({ operations: [{ type: "layout.patch", nodeId: count.id, changes: { weight: marker } }] }, "operations"),
        { "operations.0.changes.weight": 2 }, { task, askAt:3 })
    const [result] = await mismatch.run()
    assert.equal(result?.kind, "question")
    assert.equal(mismatch.sent.length, 3)
})

const withWeight = (weight: unknown) => ({ id: "root", type: "container", direction: "horizontal",
    children: [{ type: "component", componentId: table.id, weight }] })
const broken = propose({ ...base, components: [table], layout: withWeight(marker) })
const fixWeight = { "layout.children.0.weight": 1 }
test("a complete replacement is revalidated directly in the original tool", async () => {
    const trial = fixture(broken, fixWeight, { answer: propose(base) })
    const [draft] = await trial.run()
    assert.ok(draft?.kind === "draft")
    assert.deepEqual(draft.document, workspaceDocumentSchema.parse(saved))
    assert.equal(trial.sent.length, 3)
})

test("a workspace repair cannot finish with standalone SQL and must fix malformed arguments before acceptance", async () => {
    const declared = toolCall("propose_workspace", { ...broken.args })
    for (const answer of [finishDraft("r1"), toolCall("propose_sql", { destination: "query", sourceId, sql: query.sql }), toolCall("repair_proposal", {}),
        toolCall("repair_proposal", { revision: 1, componentId: count.id, edits: [] }),
        toolCall("repair_proposal", { revision: 1, edits: [{op:"remove",path:["filters"]}] })]) {
        const trial = fixture(declared, fixWeight, { answer, retryFix: true })
        const [draft] = await trial.run()
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...saved, components: [table], layout: withWeight(1) }))
        assert.equal(trial.sent.length, 4)
    }
})

test("cancellation, cumulative transport limits and exhausted tool calls stop the correction before dispatch", async () => {
    const stop = new AbortController()
    const cancelled = fixture(broken, fixWeight)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    const over = fixture(broken, fixWeight, { bytes: Math.floor(defaultAssistantLimits.requestKiB * 1024 / 2) })
    assertClarification(await over.run())
    assert.equal(over.sent.length, 2)
    const toolCalls = 8
    const reads = Array.from({ length: toolCalls - 2 }, (_, i) =>
        toolCall("list_datasets", { sourceId, search: target.tableName.slice(0, i + 1) }))
    const exhausted = fixture(broken, fixWeight, { reads, toolCalls })
    assert.partialDeepStrictEqual((await exhausted.run())[0], { kind: "text", modelText: true, blocked: "turn_limit" })
    assert.equal(exhausted.sent.length, 3)
    assert.partialDeepStrictEqual(JSON.parse(exhausted.sent[2]!), { purpose: "explain_failure", stopped: "tools" })
})

test("an invalid patch inside the selected component returns the actual schema error to the planner", async () => {
    const task = assistantInput({ current: workspaceDocumentSchema.parse(saved), targetComponentId: table.id,
        instruction: "调整表格", datasourceIds: [sourceId] })
    const trial = fixture(propose({ operations: [
        { type: "component.update", componentId: table.id, changes: { undeclared: marker } },
    ] }, "operations"), {}, { task, askAt: 3 })
    const [block] = await trial.run()
    assert.equal(block?.kind, "question")
    const issue = JSON.parse(trial.sent[2]!).validation[0]
    assert.deepEqual(issue.path, ["candidate", "operations", 0, "changes"])
    assert.equal(issue.code, "unrecognized_keys")
})
