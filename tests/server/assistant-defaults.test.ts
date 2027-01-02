import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { timeRangeSchema } from "../../shared/schemas/time-range.js"
import { draftDiagnostics } from "../../server/ai/draft-validation.js"
import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { fixturePrepareRead, fixtureSchema, assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const today = { type: "calendar", unit: "day" } as const
const yesterday = { ...today, offset: -1 }
const other = randomUUID()
const target = { sourceId, tableName: "events" }
const columns = [{ name: "id", type: "INTEGER", nullable: false }, { name: "category", type: "TEXT" }, { name: "seen", type: "DATETIME" }]
const describe = toolCall("describe_dataset", {})
const query = (sql: string) => toolCall("propose_workspace", { create: { queries: [{ sql }], components: [{ type: "table" }] } })
const create = (candidate: object) => toolCall("propose_workspace", {create:proposalDocument(candidate)})

function simulate(steps: unknown[], options: { ids?: string[]; moreDates?: boolean; dateOnly?: boolean; tables?: string[]; instruction?: string } = {}) {
    const sent: string[] = []
    const calls: string[] = []
    const original = structuredClone(steps)
    const assistant = new WorkspaceAssistant({
        getPublic: id => ({ id, name: "活动", engine: "sqlite" }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async id => fixtureSchema({
            warnings: [],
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

test("metadata batches, projections and query binding share the unique source", async () => {
    const batch = { kind: "metadata", calls: [describe, toolCall("describe_dataset", { sourceId, tableName: "events" })] }
    const task = simulate([batch, query("SELECT category FROM events")])
    const document = await task.run()
    assert.equal(task.sent.length, 2)
    assert.deepEqual(task.calls, ["describe_dataset:ok", "propose_workspace:ok"])
    assert.partialDeepStrictEqual(document.queries[0], { datasourceId: sourceId, table: "events", fields: ["category"] })
})

test("creation supplies identifiers and titles but never infers SQL, time fields or periods", async () => {
    const periods = [today, yesterday, { type: "rolling", unit: "day", count: 7 }, { type: "rolling", unit: "day", count: 30 }]
    const sql = "SELECT id, seen FROM events"
    const task = simulate([describe, create({ queries: [{ sql }], components: periods.map(range => ({
        type: "count", period: { field: "seen", range },
    })) }), finishDraft("r2")], { instruction: "最近一年" })
    const document = await task.run()
    assert.equal(document.queries[0]?.sql, sql)
    assert.deepEqual(document.components.map(c => c.type === "count" && c.period?.range), periods)
})

test("a count card cannot re-count an ungrouped aggregate row", async () => {
    const sql = "SELECT COUNT(id) AS n FROM events"
    const task = simulate([describe, create({ queries: [{ sql }], components: [{ type: "count" }] }),
        create({ queries: [{ sql }], components: [{ type: "metric", field: "n" }] }), finishDraft("r3")])
    const document = await task.run()
    assert.equal(document.components[0]?.type, "metric")
    assert.equal(document.queries[0]?.sql, sql)
})

test("a fixed range stays fixed regardless of the relative phrase used", async () => {
    const range = { type: "fixed", from: "2024-01-01", to: "2024-01-10" }
    const doc = await simulate([describe, create({ queries: [{ sql: "SELECT id FROM events" }],
        components: [{ type: "table", period: { field: "seen", range } }] }), finishDraft("r2")],
        { instruction: "给我最近一周" }).run()
    const table = doc.components[0]
    assert.ok(table?.type === "table")
    assert.deepEqual(table.period?.range, range)
})

test("no source substitution under ambiguity and no implicit projection on invalid SQL", async () => {
    const request = query("SELECT id FROM events")
    const inspect = toolCall("describe_dataset", target)
    assertClarification(await simulate([inspect, request, request], { ids: [sourceId, other] }).respond())
    const missing = query("SELECT unseen FROM events")
    assertClarification(await simulate([describe, missing, missing]).respond())
})

test("a malformed question gets protocol feedback without replaying its rejected text", async () => {
    const step = { kind: "finish", blocks: [{ kind: "question", text: "请提供 queryId 和 layout.width？".repeat(16) }] }
    const task = simulate([describe, step, query("SELECT category FROM events")])
    assert.equal((await task.run()).components[0]?.type, "table")
    assert.ok(task.sent[2]!.includes("validation"))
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
    for (const card of [{ type: "count" }, { type: "table" }, { type: "chart", chartType: "bar", xField: "category", yField: "id" }]) {
        const candidate = { version: 3, title: "统计", queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT id, category FROM events" }],
            components: [{ ...card, id: "c", queryId: "q", title: "最近 7 天",
                period: { field: "seen", range: { type: "rolling", unit: "day", count: 0 } } }] }
        const proposal = { mode:"create",candidate }
        const path = ["candidate","components",0,"period","range","count"]
        const store = new ProposalStore()
        store.reject({kind:"call",tool:"propose_workspace",args:proposal}, [{code:"too_small",path,reason:"minimum 1"}])
        for (const value of [7,30]) {
            const repaired = store.apply({revision:1,edits:[{path,op:"set",value}]})
            const doc = repaired.args.candidate as typeof candidate
            assert.ok(timeRangeSchema.safeParse(doc.components[0]?.period.range).success)
            assert.equal(doc.components[0]?.period.range.count,value)
        }
        assert.ok(!timeRangeSchema.safeParse(candidate.components[0]?.period.range).success)
    }
})

test("a missing filter binding is never a presentation fix, and diagnostics retain only contract paths", () => {
    for (const key of ["controls", "pageFilters"]) {
        const candidate = { version: 3, title: "记录", queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT id, category FROM events" }],
            components: [{ id: "t", queryId: "q", title: "表格", type: "table",
                [key]: [{ id: "f", label: "分类", operator: "eq", valueType: "text", defaultValue: "pending" }] }] }
        const store = new ProposalStore()
        store.reject({kind:"call",tool:"propose_workspace",args:{ mode:"create",candidate }}, [{path:["candidate","components",0,key,0,"field"],code:"invalid_type",reason:"field"}])
        assert.deepEqual(store.context()?.editable, [])
    }
    const [issue] = draftDiagnostics([{ code: "invalid_document", path: ["components", 1, "layout", "private-key"], message: "private-value" }])
    const event = traceEventSchema.parse({ kind: "rejection", issues: 1, ...issue, rule: "unrecognized_keys" })
    assert.ok(event.kind === "rejection" && event.rule === "unrecognized_keys")
    assert.deepEqual(issue?.path, ["components", 1, "layout", "*"])
    assert.doesNotMatch(JSON.stringify(event), /private/)
    assert.ok(!traceEventSchema.safeParse({ ...event, path: ["private-key"] }).success)
    assert.ok(!traceEventSchema.safeParse({ ...event, rule: "private-message" }).success)
})
