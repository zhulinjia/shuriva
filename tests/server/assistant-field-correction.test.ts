import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { correctionFields } from "../../server/ai/schemas/field-correction.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { rangeLabel } from "../../shared/calendar-days.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertClarification, assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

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
    toolCalls?: number
    reads?: ReturnType<typeof toolCall>[]
    replanAt?: 3 | 4
    retryFix?: boolean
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
        async request(context, { beforeSend, tools }) {
            const wire = JSON.stringify(context)
            beforeSend(options.bytes ?? Buffer.byteLength(wire))
            sent.push(wire)
            if (sent.length === 1) {
                const read = task.editor ? toolCall("describe_workspace", {}) : toolCall("describe_dataset", target)
                return options.reads ? { kind: "metadata", calls: [...options.reads, read] } : read
            }
            if (sent.length === 2) return rejected
            if (sent.length === options.replanAt) {
                assert.deepEqual(Object.keys(tools), ["replan"])
                assert.ok(context && typeof context === "object" && "validation" in context)
                return { kind: "finish", blocks: [{ kind: "question", text: "按哪个时间字段统计？", options: [] }] }
            }
            const retrying = sent.length === 4 && options.retryFix
            if (!retrying) assert.equal(sent.length, 3, "unexpected further model call")
            assert.ok(context && typeof context === "object" && "correction" in context)
            assert.deepEqual(Object.keys(tools), ["repair_workspace", "replan"])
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
            if (retrying) {
                assert.ok("validation" in context && Array.isArray(context.validation))
                assert.ok(context.validation.some(issue => issue.path.length === 0 || issue.path[0] === "fix1"))
            } else if (options.answer) return options.answer
            return toolCall("repair_workspace", args)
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
    }, { task: assistantInput({ instruction: "显示编号列表和订单金额柱状图", datasourceIds: [sourceId] }) }).deliver()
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
    const trial = fixture(step, { "period.range.offset": -1 }, { task, replanAt: 3 })
    assertClarification(await trial.run())
    assert.equal(trial.sent.length, 3)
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
    const denied = fixture(propose(candidate), { "components.0.period.field": privateField }, { replanAt: 4 })
    assertClarification(await denied.run())
    assert.equal(denied.sent.length, 4)
    const task = assistantInput({ current: workspaceDocumentSchema.parse(base), targetComponentId: table.id,
        instruction: "调整当前表格宽度", datasourceIds: [sourceId] })
    const mismatch = fixture(propose({ operations: [{ type: "layout.update", componentId: count.id, width: 3 }] }, "operations"),
        { "operations.0.width": "half" }, { task })
    const [result] = await mismatch.run()
    assert.equal(result?.kind, "question")
    assert.equal(mismatch.sent.length, 3)
})

test("a period repair preserves the original typed filter without replaying its value", async () => {
    const step = toolCall("query_dataset", {
        ...target, mode: "count", periods: { field, ranges: [{ type: "rolling", unit: "day" }] },
        filters: [{ field: "status", operator: "eq", value: marker }],
    })
    const trial = fixture(step, { "periods.ranges.0.count": 7 })
    const [result] = await trial.run()
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document.queries[0]?.filters, [{ field: "status", operator: "eq", value: marker }])
    assert.equal(trial.sent.length, 3)
})

test("query corrections expose types and unsupported operators without exposing private enum members or rejected values", async () => {
    const customer = randomUUID()
    const filters = [
        { field: "customer", operator: "ne", value: customer },
        { field: "state", operator: "eq", value: "bad-enum-value" },
        { field, operator: "gte", value: "2026-01-05T00:00:00" },
    ]
    const corrected = [
        { field: "customer", operator: "eq", value: customer },
        { field: "state", operator: "eq", value: "complete" },
        { field, operator: "gte", value: "2026-01-05" },
    ]
    const columns = [
        { name: "customer", type: "uuid" }, { name: "state", type: "enum", enumValues: ["complete", marker] },
        { name: field, type: "timestamp" },
    ]
    const steps = [toolCall("describe_dataset", target), toolCall("query_dataset", { ...target, mode: "count", filters })]
    let repairs = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "示例", engine: "postgresql" }),
        isScopeCurrent: () => true,
        describe: async () => ({ preferences: emptyDatasourcePreferences(), warnings: [], tables: [{ name: target.tableName, columns }] }),
    }, () => ({
        async request(context, { tools }) {
            assert.ok(!JSON.stringify(context).includes(marker))
            if (steps.length) return steps.shift()
            assert.ok(tools.repair_workspace && tools.replan)
            const schema = await asSchema(tools.repair_workspace.inputSchema).jsonSchema
            assert.deepEqual(schema.required, ["fix1", "fix2", "fix3"])
            const wire = JSON.stringify([context, schema])
            for (const secret of [marker, ...filters.map(item => item.value)]) assert.ok(!wire.includes(secret))
            assert.match(wire, /YYYY-MM-DD/)
            assert.match(wire, /state · enum/)
            if (++repairs === 1) return toolCall("repair_workspace", { fix1: { operator: "eq" } })
            assert.equal(repairs, 2)
            assert.ok(context && typeof context === "object" && "validation" in context && Array.isArray(context.validation))
            assert.deepEqual(context.validation[0].path, ["fix1", "value"])
            return toolCall("repair_workspace", { fix1: { operator: "eq", value: customer },
                fix2: { value: "complete" }, fix3: { value: "2026-01-05" } })
        },
    }))
    const [draft] = await assistant.turn(assistantInput({ instruction, datasourceIds: [sourceId] }), turnOptions)
    assert.ok(draft?.kind === "draft", JSON.stringify(draft))
    assert.deepEqual(draft.document.queries[0]?.filters, corrected)
})

test("row and aggregate repairs target only the rejected operand, preserving private numeric predicates", async () => {
    const alias = "reserved_" + randomUUID()
    const columns = [{ name: "amount", type: "INTEGER" }]
    const saved = { field: "amount", operator: "gt", value: 376051 }
    const current = workspaceDocumentSchema.parse({
        ...base, components: [table], queries: [{ ...query, fields: [alias], filters: [saved],
            aggregates: [{ field: "amount", as: alias, fn: "sum" }] }],
    })
    for (const clause of ["filters", "having"] as const) {
        const submitted = { field: clause === "having" ? alias : "amount", operator: "lt", value: marker }
        const fixed = { ...submitted, value: 500000 }
        const task = assistantInput({ instruction: "再设一个上限", datasourceIds: [sourceId], current })
        const rejected: string[] = []
        let index = 0
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id: sourceId, name: "记录", engine: "sqlite" }),
            isScopeCurrent: () => true,
            describe: async () => ({ preferences: emptyDatasourcePreferences(), warnings: [], tables: [{ name: target.tableName, columns }] }),
        }, () => ({
            async request(context, { tools }) {
                const wire = JSON.stringify(context)
                assert.ok(!wire.includes(marker) && !wire.includes(String(saved.value)))
                if (++index === 1) return toolCall("describe_dataset", target)
                if (index === 2) return toolCall("describe_workspace", {})
                if (index === 3) {
                    const token = wire.match(/__SHURIVA_FILTER_[\da-f-]+_\d+__/)?.[0]
                    assert.ok(token)
                    const filters = [{ ...saved, value: token }]
                    const changed = clause === "having" ? { filters, having: [submitted] } : { filters: [...filters, submitted] }
                    return propose({ ...current, queries: [{ ...current.queries[0], ...changed }] }, "replace")
                }
                assert.equal(index, 4)
                assert.ok(tools.replan && tools.repair_workspace)
                const schema = await asSchema(tools.repair_workspace.inputSchema).jsonSchema
                assert.deepEqual(schema.required, ["fix1"])
                assert.ok(!JSON.stringify(schema).includes(alias))
                if (clause === "having") assert.match(JSON.stringify(schema), /having\[0\]/)
                return toolCall("repair_workspace", { fix1: { value: fixed.value } })
            },
        }))
        const [draft] = await assistant.turn(task, {
            ...turnOptions, onDraftRejected: issues => { rejected.push(...issues.map(issue => issue.path.join("."))) },
        })
        assert.deepEqual(rejected, [clause === "having" ? "queries.0.having.0.value" : "queries.filters.value"])
        assert.ok(draft?.kind === "draft", JSON.stringify(draft))
        const expected = clause === "having" ? { having: [fixed] } : { filters: [saved, fixed] }
        assert.deepEqual(draft.document.queries, [{ ...current.queries[0], ...expected }])
    }
})

const broken = propose({ ...base, components: [{ ...table, layout: { width: marker } }] })
const width = { "components.0.layout.width": "full" }
test("a repair cannot replace the original tool and must fix malformed arguments before acceptance", async () => {
    for (const answer of [finishDraft("r1"), propose(base)]) {
        const trial = fixture(broken, width, { answer })
        assertClarification(await trial.run())
        assert.equal(trial.sent.length, 3)
    }
    for (const answer of [toolCall("repair_workspace", {}),
        toolCall("repair_workspace", { fix1: "half", componentId: count.id }),
        toolCall("repair_workspace", { fix1: "full", filters: [] }), toolCall("repair_workspace", { fix1: 4 })]) {
        const trial = fixture(broken, width, { answer, retryFix: true })
        const [draft] = await trial.run()
        assert.ok(draft?.kind === "draft")
        assert.deepEqual(draft.document, workspaceDocumentSchema.parse({ ...base, components: [{ ...table, layout: { width: "full" } }] }))
        assert.equal(trial.sent.length, 4)
    }
})

test("cancellation, cumulative transport limits and exhausted tool calls stop the correction before dispatch", async () => {
    const stop = new AbortController()
    const cancelled = fixture(broken, width)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    const over = fixture(broken, width, { bytes: 500_000 })
    assertClarification(await over.run())
    assert.equal(over.sent.length, 2)
    const toolCalls = 8
    const reads = Array.from({ length: toolCalls - 2 }, (_, i) =>
        toolCall("list_datasets", { sourceId, search: target.tableName.slice(0, i + 1) }))
    const exhausted = fixture(broken, width, { reads, toolCalls })
    assertClarification(await exhausted.run())
    assert.equal(exhausted.sent.length, 2)
})

test("an invalid patch inside the selected component returns the actual schema error to the planner", async () => {
    const task = assistantInput({ current: workspaceDocumentSchema.parse(base), targetComponentId: table.id,
        instruction: "调整表格", datasourceIds: [sourceId] })
    const trial = fixture(propose({ operations: [
        { type: "component.update", componentId: table.id, changes: { undeclared: marker } },
    ] }, "operations"), {}, { task, replanAt: 3 })
    const [block] = await trial.run()
    assert.equal(block?.kind, "question")
    const issue = JSON.parse(trial.sent[2]!).validation[0]
    assert.deepEqual(issue.path, ["candidate", "operations", 0, "changes"])
    assert.equal(issue.code, "unrecognized_keys")
})
