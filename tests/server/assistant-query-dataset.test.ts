import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { test } from "node:test"
import Database from "better-sqlite3"
import { seedModelService } from "../fixtures/model-service.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"
import { assistantInput, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("a selected schema supports direct count, group count and controlled rows without a model delivery call", async (t) => {
    const { app, storage, directory, login, createSource } = await createFixture(t)
    const cookie = await login()
    const path = join(directory, "count.sqlite")
    const db = new Database(path)
    try {
        db.exec(`CREATE TABLE other_ledger (seq INTEGER NOT NULL);
            CREATE TABLE ledger (stage TEXT, seq INTEGER NOT NULL, private TEXT);
            INSERT INTO ledger VALUES ('closed', 1, 'private-value'), ('closed', 2, NULL), (NULL, 3, NULL)`)
    } finally {
        db.close()
    }
    const sourceId = await createSource(cookie, "记录", path)
    const request = (payload: object, url = "assistant/turns") =>
        app.inject({ method: "POST", url: "/api/" + url, headers: { ...WRITE_HEADERS, cookie }, payload })
    const input = assistantInput({ instruction: "只查结构", datasourceIds: [sourceId] })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const target = { sourceId, tableName: "ledger" }
    const describe = toolCall("describe_dataset", target)
    const steps: unknown[] = [describe, { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }]
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body))
        return Response.json(chatToolReply(steps.shift(), "assistant_step"))
    })
    const structure = assistantResponseSchema.parse((await request(input)).json()).blocks[0]
    assert.ok(structure?.kind === "evidence" && structure.objectRef)
    const continuation = { goal: input.instruction, objectRef: structure.objectRef }
    async function ask(instruction: string, plan: object) {
        const start = sent.length
        steps.push(describe, toolCall("query_dataset", { ...target, ...plan }))
        const result = await request({ ...input, requestId: randomUUID(), instruction, continuation })
        assert.equal(result.statusCode, 200, result.body)
        assert.equal(sent.length - start, 2)
        const [draft] = assistantResponseSchema.parse(result.json()).blocks
        assert.ok(draft?.kind === "draft" && draft.presentation === "live" && draft.document.version === 2)
        return draft.document
    }
    const preview = async (document: object, componentId: string) => {
        const result = await request({ document, componentId }, "workspaces/preview")
        assert.equal(result.statusCode, 200, result.body)
        return result.json().rows
    }
    const total = await ask("全表多少笔", { mode: "count" })
    assert.deepEqual(await preview(total, "total"), [{ count: 3 }])
    const grouped = await ask("按 stage 分组统计笔数", { mode: "count", groupBy: ["stage"] })
    assert.equal(grouped.queries[0]?.aggregates?.[0]?.field, "seq")
    assert.deepEqual(await preview(grouped, "list"), [{ stage: null, 记录数: 1 }, { stage: "closed", 记录数: 2 }])
    const rows = await ask("查看编号，按状态筛选并显示总数", {
        mode: "rows", fields: ["seq"], includeCount: true, controls: [{ field: "stage", operator: "eq" }],
        orderBy: { field: "seq", direction: "desc" }, limit: 1,
    })
    const count = rows.components.find((item) => item.type === "count")
    assert.ok(count && !("filtersFrom" in count))
    assert.equal(count?.pageFilters?.[0]?.id, "filter0")
    assert.deepEqual(await preview(rows, "list"), [{ seq: 3 }])
    assert.deepEqual(await preview(rows, "total"), [{ count: 3 }])
    const direct = { ...input, requestId: randomUUID(), instruction: "查看整表笔数", tableTarget: target }
    steps.push(describe, toolCall("query_dataset", { ...target, mode: "count" }))
    assert.equal((await request(direct)).statusCode, 200)
    steps.push(toolCall("list_datasets", {}), { kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] })
    const listed = await request({ ...direct, requestId: randomUUID() })
    const [catalog] = assistantResponseSchema.parse(listed.json()).blocks
    assert.ok(catalog?.kind === "evidence")
    assert.deepEqual(catalog.rows.map(({ cells }) => cells[1]), ["ledger"])
    const other = { sourceId, tableName: "other_ledger" }
    for (const step of [toolCall("describe_dataset", other), toolCall("query_dataset", { ...other, mode: "count" })]) {
        steps.push(step)
        const start = sent.length
        const denied = await request({ ...direct, requestId: randomUUID() })
        assert.equal(denied.statusCode, 502)
        assert.equal(denied.json().code, "ai_invalid_tool_call")
        assert.equal(sent.length - start, 1)
    }
    assert.doesNotMatch(sent.slice(-4).join(""), /other_ledger/)
    const before = sent.length
    for (const tableTarget of [{ ...target, tableName: "removed" }, { ...target, sourceId: randomUUID() }]) {
        assert.ok((await request({ ...direct, requestId: randomUUID(), tableTarget })).statusCode >= 400)
    }
    assert.ok((await request({ ...direct, requestId: randomUUID(), continuation })).statusCode >= 400)
    assert.equal((await request({ ...direct, requestId: randomUUID(), continuation: { pageRef: "conflict" } })).statusCode, 400)
    assert.equal(sent.length, before, "stale or conflicting table targets must not reach the model")
    assert.doesNotMatch(sent.join(""), /private-value|closed/)
})

test("list planning exposes actual control capabilities and rejects incompatible bindings without changing the read", async () => {
    const sourceId = randomUUID()
    const tableName = randomUUID()
    const target = { sourceId, tableName }
    const input = assistantInput({ instruction: "显示用户列表", datasourceIds: [sourceId] })
    const columns = [
        { name: "seq", type: "int" }, { name: "label", type: "varchar(64)" },
        { name: "created", type: "datetime" }, { name: "day", type: "date" },
    ]
    const steps: unknown[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "记录", engine: "mysql" }),
        describe: async () => ({ tables: [{ name: tableName, columns }], preferences: emptyDatasourcePreferences(), warnings: [] }),
        isScopeCurrent: () => true,
    }, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_dataset", target)
            const schema = results[0]?.data as { columns: { controlOperators: string[] }[] }
            assert.deepEqual(schema.columns.map((column) => column.controlOperators), [
                ["eq", "range"], ["contains", "eq"], [], ["eq", "range"],
            ])
            return steps.shift()
        },
    }))
    const orderBy = { field: "created", direction: "desc" }
    const run = (args: object) => {
        steps.push(toolCall("query_dataset", { ...target, mode: "rows", fields: ["seq", "label"], orderBy, ...args }))
        return assistant.turn(input, turnOptions)
    }
    const [draft] = await run({ fields: ["seq", "label", "created"], limit: 10 })
    assert.ok(draft?.kind === "draft" && draft.presentation === "live")
    assert.deepEqual(draft.document.queries[0]?.orderBy, orderBy)
    assert.equal(draft.document.queries[0]?.limit, 10)
    for (const control of [{ field: "seq", operator: "contains" }, { field: "created", operator: "range" }]) {
        await assert.rejects(run({ controls: [control] }), { reason: "ai_query_control_unsupported" })
    }
    await assert.rejects(run({ fields: ["seq", "unknown"] }), { reason: "ai_query_fields_unavailable" })
    await assert.rejects(run({ distinct: true }), { reason: "ai_query_order_invalid" })
    await assert.rejects(run({ filters: [{ field: "created", operator: "eq", value: "private" }] }), {
        reason: "ai_query_filter_invalid",
    })
})

test("direct query delivery requires observed fields and revalidates schema and session", async () => {
    const sourceId = randomUUID()
    const tableName = randomUUID()
    const target = { sourceId, tableName }
    const input = assistantInput({ instruction: "汇总", datasourceIds: [sourceId] })
    const run = (args: object, option?: "skip" | "drift" | "cancel") => {
        let changed = false
        const controller = new AbortController()
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id: sourceId, engine: "sqlite", name: "记录" }),
            describe: async () => ({
                tables: [{ name: tableName, columns: Array.from({ length: 41 }, (_, i) =>
                    ({ name: "c" + i, type: changed ? "INTEGER" : "TEXT" })) }],
                preferences: emptyDatasourcePreferences(), warnings: [],
            }),
            isScopeCurrent: () => true,
        }, () => ({
            async request(context) {
                if (option !== "skip" && !(context as MockContext).results.length) return toolCall("describe_dataset", target)
                changed = option === "drift"
                return toolCall("query_dataset", { ...target, ...args })
            },
        }))
        return assistant.turn(input, {
            ...turnOptions,
            signal: controller.signal,
            onStage(stage) { if (stage === "delivery" && option === "cancel") controller.abort() },
        })
    }
    const plan = { mode: "rows", fields: ["c0"] }
    assert.equal((await run(plan, "skip"))[0]?.kind, "draft")
    await assert.rejects(run(plan, "drift"), { reason: "ai_source_scope_changed" })
    await assert.rejects(run(plan, "cancel"), ServiceError)
    for (const invalid of [
        { sourceId: randomUUID() }, { fields: ["c40"] }, { fields: ["hidden"] }, { sql: "never" }, { limit: 201 },
        { fields: ["c0", "c0"] }, { distinct: true, includeCount: true }, { groupBy: ["c0"] },
    ]) await assert.rejects(run({ ...plan, ...invalid }), ServiceError)
    for (const field of ["c40", "hidden"]) {
        await assert.rejects(run({ ...plan, controls: [{ field, operator: "eq" }] }), { reason: "ai_query_fields_unavailable" })
    }
    const [clarification] = await run({ ...plan, filters: [{ field: "c0", operator: "eq", value: "unknown" }] })
    assert.equal(clarification?.kind, "question")
    const [noNonNullKey] = await run({ mode: "count", groupBy: ["c0"] })
    assert.equal(noNonNullKey?.kind, "question")
})

function correctionCase() {
    const sourceId = randomUUID()
    const tableName = randomUUID()
    const target = { sourceId, tableName }
    const input = assistantInput({ instruction: "按记录类型统计笔数", datasourceIds: [sourceId] })
    const inspect = toolCall("describe_dataset", target)
    const plan = { ...target, mode: "count", groupBy: ["category"] }
    const fixed = toolCall("query_dataset", plan)
    const marker = "must-not-replay-" + randomUUID().repeat(4)
    const broken = toolCall("query_dataset", { ...plan, title: marker })
    const sent: string[] = []
    const tools: string[] = []
    const usage: string[] = []
    function run(steps: unknown[], drift = false) {
        let reads = 0
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id: sourceId, engine: "mysql", name: "记录" }),
            describe: async () => ({
                tables: [tableName, "other"].map((name) => ({
                    name, columns: [
                        { name: "category", type: drift && reads++ >= 2 ? "INT" : "TEXT", nullable: false },
                    ],
                })),
                preferences: emptyDatasourcePreferences(), warnings: [],
            }),
            isScopeCurrent: () => true,
        }, () => ({
            async request(context, { beforeSend }) {
                const payload = JSON.stringify(context)
                beforeSend(Buffer.byteLength(payload))
                sent.push(payload)
                return steps.shift()
            },
        }))
        return assistant.turn(input, {
            ...turnOptions,
            onToolEvent(event) { tools.push(event.tool + ":" + event.code) },
            onUsage(value) { usage.push(value.repair) },
        })
    }
    return { run, inspect, plan, fixed, broken, marker, sent, tools, usage }
}

test("a reused observation costs one model request but no additional tool call during correction", async () => {
    const { run, inspect, broken, fixed, sent, tools } = correctionCase()
    const pages = Array.from({ length: 5 }, (_, cursor) => toolCall("list_datasets", { cursor }))
    const [draft] = await run([inspect, inspect, ...pages, broken, fixed])
    assert.equal(draft?.kind, "draft")
    assert.equal(sent.length, 9)
    assert.equal(tools.length, 8)
    assert.deepEqual(tools.slice(-2), ["query_dataset:invalid_input", "query_dataset:ok"])
})

test("one query correction uses the authorized schema without echoing invalid arguments", async () => {
    for (const missing of [true, false]) {
        const { run, inspect, broken, fixed, marker, sent, tools, usage } = correctionCase()
        const [draft] = await run(missing ? [fixed] : [inspect, broken, fixed])
        assert.ok(draft?.kind === "draft" && draft.presentation === "live")
        assert.deepEqual(draft.document.queries[0]?.groupBy, ["category"])
        assert.deepEqual(usage, ["accepted"])
        assert.deepEqual(tools, missing
            ? ["query_dataset:scope_restricted", "describe_dataset:ok", "query_dataset:ok"]
            : ["describe_dataset:ok", "query_dataset:invalid_input", "query_dataset:ok"])
        assert.equal(sent.length, missing ? 1 : 3)
        if (!missing) {
            const retry = JSON.parse(sent.at(-1)!)
            assert.equal(retry.queryCorrection, "invalid_arguments")
            assert.deepEqual(retry.results.map((item: { tool: string }) => item.tool), ["describe_dataset"])
        }
        assert.ok(!sent.join("").includes(marker))
    }
})

test("a correction cannot redirect, remove a filter or grouping, exceed the tool budget, or retry twice", async () => {
    const { run, inspect, fixed, broken, plan, sent, tools, usage, marker } = correctionCase()
    const invalid = { reason: "ai_invalid_tool_call" }
    for (const next of [broken, inspect, toolCall("query_dataset", { ...plan, sourceId: randomUUID() }),
        toolCall("query_dataset", { ...plan, tableName: "other" }), toolCall("query_dataset", { ...plan, groupBy: undefined })]) {
        const start = sent.length
        await assert.rejects(run([inspect, broken, next, fixed]), invalid)
        assert.equal(sent.length - start, 3)
        assert.equal(usage.at(-1), "attempted")
    }
    const filters = [{ field: "category", operator: "eq", value: "private-value" }]
    await assert.rejects(run([toolCall("query_dataset", { ...plan, title: marker, filters }), fixed]), invalid)
    assert.doesNotMatch(sent.join(""), /private-value/)
    await assert.rejects(run([broken, fixed], true), { reason: "ai_source_scope_changed" })
    for (const extra of [{ sourceId: randomUUID() }, { tableName: "unknown" }, { sql: "forbidden" }, { title: "x".repeat(101_000) }]) {
        const start = sent.length
        await assert.rejects(run([toolCall("query_dataset", { ...plan, ...extra }), fixed]), invalid)
        assert.equal(sent.length - start, 1)
        assert.equal(usage.at(-1), "none")
    }
    const pages = Array.from({ length: 6 }, (_, cursor) => toolCall("list_datasets", { cursor }))
    await assert.rejects(run([...pages, broken, fixed]), { reason: "ai_tool_budget_exhausted" })
    assert.ok(!tools.slice(-7).includes("describe_dataset:ok"))
})

test("missing evidence runs the unchanged limited and ordered read without a second model decision", async () => {
    const { run, plan: { sourceId, tableName }, sent, tools } = correctionCase()
    const orderBy = { field: "category", direction: "desc" }
    const rows = { sourceId, tableName, mode: "rows", fields: ["category"] }
    const [draft] = await run([
        toolCall("query_dataset", { ...rows, limit: 1, orderBy }),
        toolCall("query_dataset", rows),
    ])
    assert.equal(sent.length, 1)
    assert.deepEqual(tools, ["query_dataset:scope_restricted", "describe_dataset:ok", "query_dataset:ok"])
    assert.ok(draft?.kind === "draft")
    assert.equal(draft.document.queries[0]?.limit, 1)
    assert.deepEqual(draft.document.queries[0]?.orderBy, orderBy)
})

test("unknown or malformed query constraints are rejected before correction", async () => {
    const { run, plan: { sourceId, tableName }, sent, usage } = correctionCase()
    const rows = { sourceId, tableName, mode: "rows", fields: ["category"] }
    const filter = { field: "category", operator: "eq", value: "x" }
    for (const extra of [
        { filter }, { filters: filter }, { filters: [{ ...filter, typo: "invalid" }] }, { filters: [{ ...filter, value: undefined }] },
        { groupBy: "category", mode: "count", fields: undefined }, { groupBy: ["category", 0], mode: "count", fields: undefined },
        { mode: undefined }, { mode: "count" }, { limit: "1" }, { orderBy: "category" }, { controls: filter },
        { includeCount: "true" }, { distinct: "1" }, { offset: 10 }, { fields: "category" },
    ]) {
        const before = sent.length
        await assert.rejects(run([toolCall("query_dataset", { ...rows, ...extra }), toolCall("query_dataset", rows)]),
            { reason: "ai_invalid_tool_call" })
        assert.equal(sent.length - before, 1)
        assert.equal(usage.at(-1), "none")
    }
})

test("display correction must preserve every original read argument", async () => {
    const { run, inspect, plan: { sourceId, tableName }, marker, usage } = correctionCase()
    const rows = {
        sourceId, tableName, mode: "rows", fields: ["category"], limit: 1,
        orderBy: { field: "category", direction: "desc" }, controls: [{ field: "category", operator: "eq" }],
        includeCount: true, distinct: false,
    }
    const original = toolCall("query_dataset", { ...rows, title: marker })
    for (const key of Object.keys(rows)) {
        const changed: Record<string, unknown> = { ...rows }
        delete changed[key]
        await assert.rejects(run([inspect, original, toolCall("query_dataset", changed)]), { reason: "ai_invalid_tool_call" })
        assert.equal(usage.at(-1), "attempted")
    }
    for (const patch of [{ limit: 50 }, { orderBy: { field: "category", direction: "asc" } }, { includeCount: false },
        { controls: [] }, { filters: [] }, { fields: ["category", "another"] }]) {
        await assert.rejects(run([inspect, original, toolCall("query_dataset", { ...rows, ...patch })]), { reason: "ai_invalid_tool_call" })
    }
    const [draft] = await run([inspect, original, toolCall("query_dataset", { ...rows, title: "分类" })])
    assert.ok(draft?.kind === "draft" && draft.document.title === "分类")
})
