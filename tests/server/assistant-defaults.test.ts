import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { correctionFields } from "../../server/ai/schemas/field-correction.js"
import { draftDiagnostics } from "../../server/ai/draft-validation.js"
import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const today = { type: "calendar", unit: "day" } as const
const yesterday = { ...today, offset: -1 }
const other = randomUUID()
const target = { sourceId, tableName: "events" }
const columns = [{ name: "id", type: "INTEGER", nullable: false }, { name: "category", type: "TEXT" }, { name: "seen", type: "DATETIME" }]
const describe = toolCall("describe_dataset", {})
const query = (args: object) => toolCall("query_dataset", args)
const create = (candidate: object) => toolCall("propose_workspace", { mode: "create", candidate })

function simulate(steps: unknown[], options: { ids?: string[]; moreDates?: boolean; dateOnly?: boolean; tables?: string[]; instruction?: string } = {}) {
    const sent: string[] = []
    const calls: string[] = []
    const original = structuredClone(steps)
    const assistant = new WorkspaceAssistant({
        getPublic: id => ({ id, name: "活动", engine: "sqlite" }),
        isScopeCurrent: () => true,
        describe: async id => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: id === other ? [] : (options.tables ?? ["events"]).map(name => ({
                name, columns: options.moreDates ? [...columns,
                    ...Array.from({ length: 40 }, (_, i) => ({ name: "data" + i, type: "TEXT" })),
                    { name: "completed", type: "DATETIME" }] : options.dateOnly
                    ? columns.map(column => column.name === "seen" ? { ...column, type: "DATE" } : column) : columns,
            })),
        }),
    }, () => ({
        async request(context, { tools, beforeSend }) {
            const request = JSON.stringify(context)
            beforeSend(Buffer.byteLength(request))
            sent.push(request)
            if (sent.length === 1) {
                const schema = await asSchema(tools.describe_dataset!.inputSchema).jsonSchema
                assert.equal(!!schema.required?.includes("sourceId"), !!options.ids)
                assert.equal(!!schema.required?.includes("tableName"), !!options.ids || !!options.tables)
            }
            return steps[sent.length - 1]
        },
    }))
    async function run() {
        try {
            const task = assistantInput({ instruction: options.instruction ?? "查看活动数据", datasourceIds: options.ids ?? [sourceId] })
            const [draft] = await assistant.turn(task, { ...turnOptions, onToolEvent: e => calls.push(e.tool + ":" + e.code) })
            assert.ok(draft?.kind === "draft")
            return draft.document
        } finally {
            assert.deepEqual(steps, original)
        }
    }
    return { run, sent, calls }
}

test("metadata batches, projections and query binding share the turn's unique target before execution", async () => {
    const batch = { kind: "metadata", calls: [describe, toolCall("get_business_rules", {})] }
    const task = simulate([batch, query({ columns: [{ field: "category", label: "分类" }] })])
    const document = await task.run()
    assert.equal(task.sent.length, 2)
    assert.deepEqual(task.calls, ["describe_dataset:ok", "get_business_rules:ok", "query_dataset:ok"])
    assert.partialDeepStrictEqual(document.queries[0], { datasourceId: sourceId, table: "events", fields: ["category"] })
    assert.partialDeepStrictEqual(document.components[0], { type: "table", title: "记录列表", queryId: document.queries[0]!.id })
})

test("read-only creation supplies identifiers, titles, a count projection and a unique observed date", async () => {
    const task = simulate([describe, create({ version: 2, queries: [{}], components: [
        { type: "count", id: "block_1", period: { range: today } },
        { type: "count", period: { range: yesterday } },
    ] }), finishDraft("r2")])
    const doc = await task.run()
    assert.equal(doc.title, "数据概览")
    assert.partialDeepStrictEqual(doc.queries[0], { datasourceId: sourceId, table: "events", fields: ["id"] })
    assert.equal(new Set(doc.components.map(c => c.id)).size, 2)
    assert.deepEqual(doc.components.map(c => c.title), ["今天", "昨天"])
    for (const c of doc.components) {
        assert.ok(c.type === "count" && c.queryId === doc.queries[0]!.id && c.period?.field === "seen")
    }
    assert.deepEqual(task.calls, ["describe_dataset:ok", "propose_workspace:ok"])
})

test("a missing output selection goes to the model once and preserves all supplied constraints", async () => {
    const rows = { mode: "rows", title: "活动详情", limit: 7 }
    for (const args of [rows, { title: rows.title, limit: 7 }]) {
        const fixes = "mode" in args ? { fix1: ["category"] } : { fix1: "rows", fix2: ["category"] }
        const task = simulate([query(args), toolCall("repair_workspace", fixes)])
        const doc = await task.run()
        assert.partialDeepStrictEqual(doc.queries[0], { fields: ["category"], limit: 7 })
        assert.equal(doc.title, rows.title)
        assert.equal(task.sent.length, 2)
        assert.ok(task.sent[1]!.includes("category"))
        assert.ok(!task.sent[1]!.includes(rows.title))
    }
    const count = await simulate([query({}), toolCall("repair_workspace", { fix1: "count" })]).run()
    assert.equal(count.components[0]?.type, "count")
    await assert.rejects(simulate([query(rows), toolCall("repair_workspace", { fix1: ["id"], limit: 8 })]).run(), { reason: "ai_invalid_workspace" })
})

test("no source substitution when an additional selected source is empty, or table guess under ambiguity", async () => {
    for (const options of [{ ids: [sourceId, other] }, { tables: ["events", "logs"] }]) {
        const task = simulate([toolCall("describe_dataset", target), query({ mode: "count" })], options)
        await assert.rejects(task.run(), { reason: "ai_invalid_tool_call" })
        assert.equal(task.sent.length, 2)
    }
    for (const bad of [{ sourceId: null }, { tableName: "wrong" }, { mode: null }]) {
        await assert.rejects(simulate([describe, query({ mode: "count", ...bad })]).run(), { reason: "ai_invalid_tool_call" })
    }
})

test("date uniqueness is checked across metadata pages, while inferred fields must be observed", async () => {
    const request = query({ periods: { ranges: [today] } })
    const direct = simulate([request])
    assert.partialDeepStrictEqual((await direct.run()).components[0], { period: { field: "seen", range: today } })
    assert.deepEqual(direct.calls, ["query_dataset:invalid_input", "describe_dataset:ok", "query_dataset:ok"])
    const simple = simulate([describe, request])
    assert.partialDeepStrictEqual((await simple.run()).components[0], { period: { field: "seen", range: today } })
    const ambiguous = simulate([describe, request, toolCall("repair_workspace", { fix1: "completed" })], { moreDates: true })
    await assert.rejects(ambiguous.run())
    assert.equal(ambiguous.sent.length, 3)
    assert.ok(!ambiguous.sent[2]!.includes("completed"))
})

test("a relative month slice binds once for rows and a separate count before pagination", async () => {
    const range = { type: "calendar", unit: "month", startDay: 10, endDay: 30 }
    const task = simulate([query({ fields: ["id"], limit: 6, period: { range }, includeCount: true })],
        { instruction: "查10号到30号的数据，显示6条并加个总数" })
    const doc = await task.run()
    assert.deepEqual(doc.components.map(c => c.type), ["count", "table"])
    assert.equal(doc.queries.length, 1)
    assert.deepEqual(doc.queries[0]?.filters, [])
    for (const card of doc.components) assert.partialDeepStrictEqual(card, { period: { field: "seen", range } })
    const request = JSON.parse(task.sent[0]!)
    assert.ok(request.calendar.year > 2000 && request.calendar.month >= 1 && request.calendar.day >= 1)
    const omitted = simulate([query({ period: { range } }), toolCall("repair_workspace", { fix1: "count" })])
    assert.partialDeepStrictEqual((await omitted.run()).components[0], { type: "count", period: { field: "seen", range } })
})

test("independent time grouping shares the period field and only stores explicit grain choices", async () => {
    const range = { type: "rolling", unit: "minute", count: 30 }
    for (const unit of [undefined, "5m", "second"]) {
        const task = simulate([describe, query({ timeBucket: unit ? { unit } : {}, period: { range } })],
            { instruction: "最近30分钟按时间分组计数" })
        const doc = await task.run()
        const bucket = doc.queries[0]?.timeBucket
        assert.equal(bucket?.field, "seen")
        assert.equal(bucket?.unit, unit)
        assert.deepEqual(doc.queries[0]?.groupBy, [bucket?.as])
        assert.deepEqual(doc.queries[0]?.orderBy, { field: bucket?.as, direction: "asc" })
        assert.partialDeepStrictEqual(doc.components[0], { type: "table", period: { field: "seen", range } })
    }
})

test("grouping keeps the original temporal binding even for an hourly window on a DATE", async () => {
    const range = { type: "rolling", unit: "hour", count: 48 }
    const task = simulate([describe, query({ groupBy: ["category"], period: { range } })],
        { dateOnly: true, instruction: "最近48小时按分类计数" })
    const doc = await task.run()
    assert.partialDeepStrictEqual(doc.components[0], { type: "table", period: { field: "seen", range } })
    assert.deepEqual(doc.queries[0]?.groupBy, ["category"])
})

test("obsolete time presets and conflicting scopes cannot become a repaired query", async () => {
    for (const args of [
        { periods: { ranges: ["last7"] } }, { mode: "count", period: { range: "today" } },
        { periods: { ranges: [today] }, period: { range: yesterday } },
        { groupBy: ["category"], periods: { ranges: [today] } },
        { timeBucket: { field: "seen" }, periods: { ranges: [today] } },
        { timeBucket: { field: "seen", unit: "raw" } },
        { mode: "rows", fields: ["id"], timeBucket: { field: "seen" } },
    ]) {
        const task = simulate([describe, query(args)])
        await assert.rejects(task.run(), { reason: "ai_invalid_tool_call" })
        assert.equal(task.sent.length, 2)
    }
})

test("a multi-property correction checks the completed range against user intent", async () => {
    const task = simulate([describe, query({ mode: "count", period: { range: { type: "rolling", unit: "bad", count: "bad" } } }),
        toolCall("repair_workspace", { fix1: "hour", fix2: 5 })], { instruction: "最近47小时的活动数量" })
    await assert.rejects(task.run(), { reason: "ai_invalid_workspace" })
    assert.equal(task.sent.length, 3)
})

test("clarification cannot hand technical parameters to the user as a single question or text", async () => {
    for (const kind of ["question", "text"]) {
        const step = { kind: "finish", blocks: [{ kind, text: "请提供 queryId 和 layout.width？" }] }
        const task = simulate([describe, step, query({ fields: ["category"] })])
        assert.equal((await task.run()).components[0]?.type, "table")
        assert.ok(task.sent[2]!.includes("invalidQuestion"))
        assert.ok(!task.sent[2]!.includes("请提供 queryId"))
    }
})

test("a valid period cannot override a specific requested range or an unambiguous card title", async () => {
    const wrong = toolCall("repair_workspace", { fix1: 0 })
    const card = create({ version: 2, queries: [{}], components: [
        { type: "count", title: "最近 7 天", period: { range: { ...today, offset: "wrong" } } },
    ] })
    await assert.rejects(simulate([describe, card, wrong], { instruction: "统计今天和最近7天的活动" }).run(),
        { reason: "ai_invalid_workspace" })
    const simple = query({ periods: { ranges: [{ ...today, offset: "wrong" }] } })
    await assert.rejects(simulate([simple, wrong], { instruction: "统计昨天的活动" }).run(),
        { reason: "ai_invalid_workspace" })
    const followUp = correctionFields("query_dataset", { ...target, mode: "count", periods: { field: "seen", ranges: [{ ...today, offset: "wrong" }] } },
        { instruction: "按完成时间", goal: "统计昨天的活动" })
    assert.ok(followUp?.schema.safeParse({ fix1: -1 }).success)
    assert.equal(followUp.schema.safeParse({ fix1: 0 }).success, false)
    const pair = create({ version: 2, queries: [{}], components: [
        { type: "count", period: { range: today }, filters: [] }, { type: "count", period: { range: { ...today, offset: "wrong" } } },
    ] })
    await assert.rejects(simulate([describe, pair, wrong], { instruction: "统计今天和昨天的活动" }).run(),
        { reason: "ai_invalid_workspace" })
})

test("the only stated card interval still constrains repairs without a time in the request", () => {
    for (const card of [{ type: "count" }, { type: "table" }, { type: "chart", chartType: "bar", xField: "category", yField: "id" }]) {
        const candidate = { version: 2, title: "统计", queries: [{ id: "q", table: "events", datasourceId: sourceId, fields: ["id", "category"] }],
            components: [{ ...card, id: "c", queryId: "q", title: "最近 7 天",
                period: { field: "seen", range: { type: "rolling", unit: "day", count: 0 } } }] }
        const proposal = { mode: "create", candidate }
        const correction = correctionFields("propose_workspace", proposal, { instruction: "统计订单" })
        assert.ok(correction?.schema.safeParse({ fix1: 7 }).success)
        assert.equal(correction.schema.safeParse({ fix1: 30 }).success, false)
        const conflict = correctionFields("propose_workspace", proposal, { instruction: "统计最近30天" })
        assert.ok(conflict)
        for (const fix1 of [7, 30]) assert.equal(conflict.schema.safeParse({ fix1 }).success, false)
    }
})

test("a missing filter binding is never a presentation fix, and diagnostics retain only contract paths", () => {
    for (const key of ["controls", "pageFilters"]) {
        const candidate = { version: 2, title: "记录", queries: [{ id: "q", table: "events", datasourceId: sourceId, fields: ["id"] }],
            components: [{ id: "t", queryId: "q", title: "表格", type: "table",
                [key]: [{ id: "f", label: "分类", operator: "eq", valueType: "text", defaultValue: "pending" }] }] }
        assert.equal(correctionFields("propose_workspace", { mode: "create", candidate }), undefined)
    }
    const [issue] = draftDiagnostics([{ code: "invalid_document", path: ["components", 1, "layout", "private-key"], message: "private-value" }])
    const event = traceEventSchema.parse({ kind: "rejection", issues: 1, ...issue, rule: "unrecognized_keys" })
    assert.ok(event.kind === "rejection" && event.rule === "unrecognized_keys")
    assert.deepEqual(issue?.path, ["components", 1, "layout", "*"])
    assert.doesNotMatch(JSON.stringify(event), /private/)
    assert.ok(!traceEventSchema.safeParse({ ...event, path: ["private-key"] }).success)
    assert.ok(!traceEventSchema.safeParse({ ...event, rule: "private-message" }).success)
})
