import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { localDay, shiftDay } from "../../shared/calendar-days.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { correctionFields } from "../../server/ai/schemas/field-correction.js"
import { draftDiagnostics } from "../../server/ai/draft-validation.js"
import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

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
    async function respond() {
        try {
            const task = assistantInput({ instruction: options.instruction ?? "查看活动数据", datasourceIds: options.ids ?? [sourceId] })
            return await assistant.turn(task, { ...turnOptions, onToolEvent: e => calls.push(e.tool + ":" + e.code) })
        } finally {
            assert.deepEqual(steps, original)
        }
    }
    return { run: async () => assertDraft(await respond()), respond, sent, calls }
}

test("metadata batches, projections and query binding share the turn's unique target before execution", async () => {
    const batch = { kind: "metadata", calls: [describe, toolCall("get_business_rules", {}),
        toolCall("get_business_rules", { field: "category" })] }
    const task = simulate([batch, query({ columns: [{ field: "category", label: "分类" }] })])
    const document = await task.run()
    assert.equal(task.sent.length, 2)
    assert.deepEqual(task.calls, ["describe_dataset:ok", "query_dataset:ok"], "zero scoped rules need no additional read")
    assert.partialDeepStrictEqual(document.queries[0], { datasourceId: sourceId, table: "events", fields: ["category"] })
    assert.partialDeepStrictEqual(document.components[0], { type: "table", title: "记录列表", queryId: document.queries[0]!.id })
})

test("read-only creation supplies identifiers, titles, a count projection and keeps the submitted date binding", async () => {
    const task = simulate([describe, create({ version: 2, queries: [{}], components: [
        { type: "count", id: "block_1", period: { field: "seen", range: today } },
        { type: "count", period: { field: "seen", range: yesterday } },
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

test("a count over a scalar aggregate never silently loses its submitted aggregation", async () => {
    for (const [field, fn] of [["id", "count"], ["category", "count"], ["id", "countDistinct"]]) {
        const data = { fields: ["total"], aggregates: [{ fn, field, as: "total" }] }
        const task = simulate([describe, create({ version: 2, queries: [data], components: [{ type: "count" }] }),
            toolCall("replan", {}), query({ mode: "aggregate", measure: { fn, field } })])
        const document = await task.run()
        assert.match(task.sent[2]!, /计数卡.*明细查询/)
        assert.equal(document.components[0]?.type, "metric")
        assert.partialDeepStrictEqual(document.queries[0]?.aggregates, [{ fn, field }])
    }
})

test("a submitted fixed range stays fixed regardless of a relative phrase in the instruction", async () => {
    const now = localDay(new Date())
    const literal = { type: "fixed", from: shiftDay(now, -6), to: now }
    const rows = query({ mode: "count", periods: { field: "seen", ranges: [literal] } })
    const recent = await simulate([describe, rows], { instruction: "最近7天的活动数" }).run()
    assert.partialDeepStrictEqual(recent.components[0], { period: { field: "seen", range: literal } })
    const explicit = await simulate([describe, rows], { instruction: literal.from + "到" + now + "的活动数" }).run()
    assert.partialDeepStrictEqual(explicit.components[0], { period: { field: "seen", range: literal } })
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
    assertClarification(await simulate([query(rows), toolCall("repair_workspace", { fix1: ["id"], limit: 8 })]).respond())
})

test("no source substitution when an additional selected source is empty, or table guess under ambiguity", async () => {
    for (const options of [{ ids: [sourceId, other] }, { tables: ["events", "logs"] }]) {
        const ambiguous = [toolCall("describe_dataset", target), query({ mode: "count" })]
        const task = simulate(ambiguous, options)
        assertClarification(await task.respond())
        assert.equal(task.sent.length, 3)
        assert.match(task.sent[2]!, /missing_binding/)
        assert.ok(!task.calls.includes("query_dataset:ok"))
        const fixed = simulate([...ambiguous, query({ ...target, mode: "count" })], options)
        assert.partialDeepStrictEqual((await fixed.run()).queries[0], { datasourceId: sourceId, table: "events" })
        assert.equal(fixed.sent.length, 3)
    }
    for (const bad of [{ sourceId: null }, { tableName: "wrong" }, { mode: null }]) {
        assertClarification(await simulate([describe, query({ mode: "count", ...bad })]).respond())
    }
})

test("a missing time binding is sent back for correction even with one observed date", async () => {
    const request = query({ mode: "count", periods: { ranges: [today] } })
    const repair = toolCall("repair_workspace", { fix1: "seen" })
    const direct = simulate([request, repair])
    assert.partialDeepStrictEqual((await direct.run()).components[0], { period: { field: "seen", range: today } })
    assert.deepEqual(direct.calls, ["query_dataset:invalid_input", "describe_dataset:ok", "query_dataset:ok"])
    const simple = simulate([describe, request, repair])
    assert.partialDeepStrictEqual((await simple.run()).components[0], { period: { field: "seen", range: today } })
    const ambiguous = simulate([describe, request, toolCall("repair_workspace", { fix1: "completed" })], { moreDates: true })
    await assert.rejects(ambiguous.run())
    assert.equal(ambiguous.sent.length, 4)
    assert.ok(!ambiguous.sent[2]!.includes("completed"))
})

test("a relative month slice binds once for rows and a separate count before pagination", async () => {
    const range = { type: "calendar", unit: "month", startDay: 10, endDay: 30 }
    const task = simulate([query({ fields: ["id"], limit: 6, period: { field: "seen", range }, includeCount: true })],
        { instruction: "查10号到30号的数据，显示6条并加个总数" })
    const doc = await task.run()
    assert.deepEqual(doc.components.map(c => c.type), ["count", "table"])
    assert.equal(doc.queries.length, 1)
    assert.deepEqual(doc.queries[0]?.filters, [])
    for (const card of doc.components) assert.partialDeepStrictEqual(card, { period: { field: "seen", range } })
    const request = JSON.parse(task.sent[0]!)
    assert.ok(request.calendar.year > 2000 && request.calendar.month >= 1 && request.calendar.day >= 1)
    const omitted = simulate([query({ period: { field: "seen", range } }), toolCall("repair_workspace", { fix1: "count" })])
    assert.partialDeepStrictEqual((await omitted.run()).components[0], { type: "count", period: { field: "seen", range } })
})

test("independent time grouping shares the period field and only stores explicit grain choices", async () => {
    const range = { type: "rolling", unit: "minute", count: 30 }
    for (const unit of [undefined, "5m", "second"]) {
        const task = simulate([describe, query({ mode: "count", timeBucket: { field: "seen", ...(unit && { unit }) }, period: { field: "seen", range } })],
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
    const task = simulate([describe, query({ mode: "count", groupBy: ["category"], period: { field: "seen", range } })],
        { dateOnly: true, instruction: "最近48小时按分类计数" })
    const doc = await task.run()
    assert.partialDeepStrictEqual(doc.components[0], { type: "table", period: { field: "seen", range } })
    assert.deepEqual(doc.queries[0]?.groupBy, ["category"])
})

test("obsolete time presets and conflicting scopes cannot become a repaired query", async () => {
    for (const args of [
        { periods: { ranges: ["last7"] } }, { mode: "count", period: { field: "seen", range: "today" } },
        { periods: { ranges: [today] }, period: { field: "seen", range: yesterday } },
        { groupBy: ["category"], periods: { ranges: [today] } },
        { timeBucket: { field: "seen" }, periods: { ranges: [today] } },
        { timeBucket: { field: "seen", unit: "raw" } },
        { mode: "rows", fields: ["id"], timeBucket: { field: "seen" } },
    ]) {
        const task = simulate([describe, query(args)])
        const blocks = await task.respond()
        assertClarification(blocks)
        assert.ok(!blocks.some(b => b.kind === "draft"))
        assert.ok(task.sent.length >= 2 && task.sent.length <= 4)
    }
})

test("a multi-property correction checks the completed range against the type contract", async () => {
    const task = simulate([describe, query({ mode: "count", period: { field: "seen", range: { type: "rolling", unit: "bad", count: "bad" } } }),
        toolCall("repair_workspace", { fix1: "hour", fix2: 5 })], { instruction: "最近47小时的活动数量" })
    assert.partialDeepStrictEqual((await task.run()).components[0], { period: { field: "seen", range: { unit: "hour", count: 5 } } })
    assert.equal(task.sent.length, 3)
})

test("a malformed question gets protocol feedback without replaying its rejected text", async () => {
    const step = { kind: "finish", blocks: [{ kind: "question", text: "请提供 queryId 和 layout.width？".repeat(16) }] }
    const task = simulate([describe, step, query({ fields: ["category"] })])
    assert.equal((await task.run()).components[0]?.type, "table")
    assert.ok(task.sent[2]!.includes("invalidQuestion"))
    assert.ok(task.sent[2]!.includes("320"))
    assert.ok(!task.sent[2]!.includes("请提供 queryId"))
})

test("ordinary prose that cites protocol-shaped identifiers is not interpreted as a request for parameters", async () => {
    const text = "这里有两项「queryId？」和「layout.width？」。"
    const task = simulate([describe, { kind: "finish", blocks: [{ kind: "text", text }] }])
    const [reply] = await task.respond()
    assert.ok(reply?.kind === "text" && reply.text === text)
    assert.equal(task.sent.length, 2)
})

test("valid offsets and rolling counts are never constrained by a card title or a previous phrase", () => {
    const followUp = correctionFields("query_dataset", { ...target, mode: "count", periods: { field: "seen", ranges: [{ ...today, offset: "wrong" }] } })
    assert.ok(followUp?.schema.safeParse({ fix1: -1 }).success)
    assert.ok(followUp.schema.safeParse({ fix1: 0 }).success)
    for (const card of [{ type: "count" }, { type: "table" }, { type: "chart", chartType: "bar", xField: "category", yField: "id" }]) {
        const candidate = { version: 2, title: "统计", queries: [{ id: "q", table: "events", datasourceId: sourceId, fields: ["id", "category"] }],
            components: [{ ...card, id: "c", queryId: "q", title: "最近 7 天",
                period: { field: "seen", range: { type: "rolling", unit: "day", count: 0 } } }] }
        const proposal = { mode: "create", candidate }
        const correction = correctionFields("propose_workspace", proposal)
        assert.ok(correction?.schema.safeParse({ fix1: 7 }).success)
        assert.ok(correction.schema.safeParse({ fix1: 30 }).success)
        assert.ok(!correction.schema.safeParse({ fix1: 0 }).success)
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
