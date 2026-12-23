import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "表_" + randomUUID()
const field = "字段_" + randomUUID()
const marker = "never-replay-" + randomUUID()
const input = assistantInput({ instruction: "让我查看列表", datasourceIds: [id] })
const describe = toolCall("describe_dataset", { sourceId: id, tableName: table })
const query = { id: "q", datasourceId: id, table, fields: [field] }
const component = { id: "c", type: "table", title: "明细", queryId: "q" }
const incomplete = { version: 2, title: "", queries: [query], components: [component], description: marker }
const complete = { ...incomplete, title: "列表", description: "" }
const propose = (candidate: object, mode = "create") => toolCall("propose_workspace", { mode, candidate })

function fixture(steps: unknown[], options: { limits?: Partial<typeof defaultAssistantLimits>; catalog?: boolean; otherTable?: string; drift?: boolean; size?: number; task?: typeof input } = {}) {
    const sent: string[] = []
    const log: unknown[] = []
    let reads = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: table, columns: [{ name: field, type: options.drift && reads++ ? "INTEGER" : "TEXT" }] },
                ...(options.catalog ? Array.from({ length: 9 }, (_, i) => ({ name: "catalog_" + i, columns: [{ name: field, type: "TEXT" }] })) : []),
                ...(options.otherTable ? [{ name: options.otherTable, columns: [{ name: field, type: "TEXT" }] }] : [])],
        }),
    }, () => ({
        async request(context, { beforeSend, tools }) {
            if (context && typeof context === "object" && "repair" in context && context.repair) {
                assert.ok("correction" in context)
                assert.deepEqual(Object.keys(tools), ["propose_workspace", "replan"])
            }
            const wire = JSON.stringify(context)
            beforeSend(options.size ?? Buffer.byteLength(wire))
            sent.push(wire)
            return steps[sent.length - 1]
        },
    }), { limits: { ...defaultAssistantLimits, ...options.limits } })
    function run(overrides: Partial<TurnOptions> = {}) {
        return assistant.turn(options.task ?? input, {
            ...turnOptions,
            onToolEvent: (event) => log.push(event),
            onDraftRejected: (issues) => log.push(issues),
            onUsage: (usage) => log.push(usage),
            ...overrides,
        })
    }
    return { sent, log, run }
}

test("a single checked correction keeps verified facts and never replays failed input or raw errors", async () => {
    const { run, sent, log } = fixture([describe, propose(incomplete), propose(complete), finishDraft("r3")])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "列表")
    assert.equal(sent.length, 4)
    assert.ok(!JSON.stringify({ sent, log }).includes(marker))
    const corrected = JSON.parse(sent[2]!)
    assert.deepEqual(corrected.repair, { mode: "create", issues: [{ code: "invalid_document", path: ["title"] }] })
    assert.deepEqual(corrected.results.map((r: { ref: string }) => r.ref), ["r1"])
    assert.ok(sent[2]!.includes(field))
    assert.deepEqual(log.at(-1), {
        requests: 4, bytes: sent.reduce((sum, item) => sum + Buffer.byteLength(item), 0), repair: "accepted",
    })
})

test("a second failure, switching mode or redirecting a correction never triggers another request", async () => {
    for (const next of [propose(incomplete), propose(complete, "replace"), describe, finishDraft("r1")]) {
        const { run, sent } = fixture([describe, propose(incomplete), next])
        assertClarification(await run())
        assert.equal(sent.length, 3)
    }
})

test("a constrained correction may ask a single business question but cannot return an unchecked result", async () => {
    const text = "希望按下单时间还是付款时间统计？"
    const question = { kind: "question", text }
    const trial = fixture([describe, propose(incomplete), { kind: "finish", blocks: [question] }])
    assert.equal(assertClarification(await trial.run()).text, text)
    assert.equal(trial.sent.length, 3)
    for (const blocks of [[question, { kind: "text", text: marker }], [{ kind: "question", text: "请提供 queryId？" }]]) {
        const invalid = fixture([describe, propose(incomplete), { kind: "finish", blocks }])
        const answer = assertClarification(await invalid.run())
        assert.ok(!answer.text.includes(marker) && !answer.text.includes("queryId"))
        assert.equal(invalid.sent.length, 3)
    }
})

test("unsupported document versions require replanning and cannot become a draft by direct resubmission", async () => {
    for (const version of [1, 3, "2", null]) {
        const { run, sent } = fixture([describe, propose({ ...complete, version }), propose(complete)])
        assertClarification(await run())
        assert.equal(sent.length, 3)
        assert.equal(JSON.parse(sent[2]!).validation[0].path[0], "version")
    }
})

test("a missing version needs a fresh proposal with the current version", async () => {
    const { version, ...unversioned } = complete
    const { run, sent } = fixture([describe, propose(unversioned), propose(complete), finishDraft("r3")])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.version === version)
    assert.deepEqual(JSON.parse(sent[2]!).repair, { mode: "create", issues: [{ code: "invalid_document", path: ["version"] }] })
})

test("a forbidden binding cannot use presentation correction or disclose the rejected field", async () => {
    for (const doc of [complete, incomplete]) {
        const { run, sent } = fixture([describe, propose({ ...doc, queries: [{ ...query, fields: ["unknown"] }] })])
        assertClarification(await run())
        assert.equal(sent.length, 3)
        assert.ok(JSON.parse(sent[2]!).validation.length)
        assert.doesNotMatch(sent[2]!, /unknown/)
    }
})

test("a schema change, cancellation or cumulative transport budget can prevent a correction", async () => {
    const steps = [describe, propose(incomplete), propose(complete)]
    const altered = fixture(steps, { drift: true })
    await assert.rejects(altered.run(), { reason: "ai_source_scope_changed" })
    assert.equal(altered.sent.length, 2)
    const expensive = fixture(steps, { size: 500_000 })
    assertClarification(await expensive.run())
    assert.equal(expensive.sent.length, 2)
    const stop = new AbortController()
    const cancelled = fixture(steps)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    assertClarification(await cancelled.run())
    assert.equal(cancelled.sent.length, 4)
    assert.ok(JSON.parse(cancelled.sent[3]!).validation.length)
})

test("equivalent reads reuse a verified page, clarify on a stall and never replay tool arguments in diagnostics", async () => {
    const again = toolCall("describe_dataset", { tableName: table, sourceId: id, cursor: 0, relationCursor: 0 })
    const { run, sent, log } = fixture([describe, again, describe])
    const [evidence, question] = await run()
    assert.ok(evidence?.kind === "evidence" && evidence.ref === "r1" && evidence.rows[0]?.cells[0] === field)
    assert.ok(question?.kind === "question" && question.blocked === "repeat_read" && question.text.includes("反复读取"))
    assert.equal(sent.length, 3)
    assert.deepEqual(JSON.parse(sent[2]!).reuse, { tool: "describe_dataset", ref: "r1" })
    assert.equal(log.length, 2)
    assert.deepEqual(log.at(-1), {
        requests: 3, bytes: sent.reduce((sum, item) => sum + Buffer.byteLength(item), 0), repair: "none",
        readDecisions: [
            { tool: "describe_dataset", ref: "r1", action: "reuse" },
            { tool: "describe_dataset", ref: "r1", action: "clarify" },
        ],
    })
    for (const secret of [id, table, field]) assert.ok(!JSON.stringify(log).includes(secret))
    const recovered = fixture([describe, again, propose(complete), finishDraft("r3")])
    assert.equal((await recovered.run())[0]?.kind, "draft")
    assert.equal(recovered.sent.length, 4)
    assert.equal(JSON.parse(recovered.sent[3]!).reuse, undefined)
    const stale = fixture([describe, again, propose(complete)], { drift: true })
    await assert.rejects(stale.run(), { reason: "ai_source_scope_changed" })
    assert.equal(stale.sent.length, 2)
    const accepted = fixture([describe, propose(complete), propose(complete)])
    assert.equal((await accepted.run())[0]?.kind, "draft")
    assert.equal(accepted.log.length, 3)
    const corrected = fixture([describe, propose(incomplete), propose(complete), propose(complete)])
    assert.equal((await corrected.run())[0]?.kind, "draft")
    assert.equal(corrected.sent.length, 4)
})

test("independent repeats and fresh evidence can lead to one atomic edit without resending the workspace", async () => {
    const current = workspaceDocumentSchema.parse(complete)
    const task = assistantInput({ instruction: "把工作台改名为季度统计", datasourceIds: [id], current })
    const edit = toolCall("describe_workspace", {})
    const submit = toolCall("propose_workspace", {
        mode: "operations", presentation: "live",
        candidate: { operations: [{ type: "workspace.rename", title: "季度统计" }] },
    })
    const { sent, log, run } = fixture([edit, edit, describe, describe, edit, submit], { task, limits: { stallLimit: 3 } })
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "季度统计")
    assert.deepEqual(draft.document.queries, current.queries)
    assert.equal(log.length, 4, "two read executions, one proposal and one usage record")
    const context = JSON.parse(sent[5]!)
    assert.deepEqual(context.progress, {
        completed: [{ tool: "describe_workspace", ref: "r1" }, { tool: "describe_dataset", ref: "r3" }],
        next: "operations",
    })
    assert.deepEqual(context.reuse, { tool: "describe_workspace", ref: "r1" })
    assert.equal(context.results.length, 2)
})

test("equivalent catalog searches and alternating duplicates do not consume the rest of the turn", async () => {
    const catalog = toolCall("list_datasets", { sourceId: id, search: table })
    const same = toolCall("list_datasets", { cursor: 0, search: " " + table.toUpperCase() + " " })
    const { run, sent, log } = fixture([catalog, describe, same, describe, catalog, propose(complete)], { limits: { stallLimit: 3 } })
    const [evidence, question] = await run()
    assert.ok(evidence?.kind === "evidence" && evidence.ref === "r1" && evidence.rows[0]?.objectRef)
    assert.equal(question?.kind, "question")
    assert.equal(sent.length, 5)
    assert.equal(log.length, 3)
    const miss = toolCall("list_datasets", { search: "nonexistent" })
    const cached = fixture([toolCall("list_datasets", {}), miss, miss])
    const [choice] = await cached.run()
    assert.ok(choice?.kind === "evidence" && choice.ref === "r1")
    assert.equal(cached.log.length, 3, "the scoped catalog was already verified")
    const progressed = fixture([miss, describe, miss, propose(complete), finishDraft("r4")])
    assert.equal((await progressed.run())[0]?.kind, "draft")
    assert.equal(progressed.log.length, 4)
})

test("reusing a read never carries observations or reminder state into another turn", async () => {
    const steps = [describe, describe, describe]
    const { run, sent, log } = fixture([...steps, ...steps])
    const [first] = await run()
    const [second] = await run({ session: "other-session" })
    assert.ok(first?.kind === "evidence" && second?.kind === "evidence")
    assert.notEqual(first.objectRef, second.objectRef)
    assert.deepEqual(JSON.parse(sent[3]!).results, [])
    assert.equal(JSON.parse(sent[3]!).progress, undefined)
    assert.equal(JSON.parse(sent[5]!).reuse.ref, "r1")
    assert.equal(log.length, 4)
})

test("reuse never broadens scope, bypasses invalid input, merges distinct pages, or spends extra requests", async () => {
    for (const other of [{ sourceId: randomUUID() }, { tableName: table + " " }, { field }, { cursor: -1 }]) {
        const invalid = toolCall("describe_dataset", { sourceId: id, tableName: table, ...other })
        assertClarification(await fixture([describe, invalid]).run())
    }
    const next = (cursor: number, relationCursor: number) => toolCall("describe_dataset", { sourceId: id, tableName: table, cursor, relationCursor })
    const pages = fixture([describe, next(1, 0), next(0, 1), describe, propose(complete), finishDraft("r5")])
    assert.equal((await pages.run())[0]?.kind, "draft")
    assert.equal(JSON.parse(pages.sent[4]!).results.length, 3)
    const stop = new AbortController()
    const cancelled = fixture([describe, describe, propose(complete)])
    await assert.rejects(cancelled.run({
        signal: stop.signal,
        assertCurrent() { if (cancelled.sent.length === 2) stop.abort() },
    }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    const accepted = fixture([describe, propose(complete), describe, describe])
    assertDraft(await accepted.run())
    const expensive = fixture([describe, describe, propose(complete)], { size: 500_000 })
    assertClarification(await expensive.run())
    assert.equal(expensive.sent.length, 2)
})

test("a configured eight-tool budget is independent of the model request count", async () => {
    const lookups = Array.from({ length: 9 }, (_, i) => toolCall("list_datasets", { search: "catalog_" + i }))
    const limits = { toolCalls: 8 }
    const exhausted = fixture(lookups, { limits, catalog: true })
    assert.match(assertClarification(await exhausted.run()).text, /工具调用上限（8 次）/)
    assert.equal(exhausted.sent.length, 9)
    const late = fixture([describe, ...lookups.slice(0, 6), propose(incomplete)], { limits, catalog: true })
    assertClarification(await late.run())
    assert.equal(late.sent.length, 8)
})

test("automatic calls can exceed eight tools and nine sends, batches use one request and local delivery costs none", async () => {
    const metadata = [describe, ...Array.from({ length: 9 }, (_, i) =>
        toolCall("list_datasets", { search: "catalog_" + i }))]
    const many = fixture([...metadata, propose(complete), finishDraft("r11")], { catalog: true })
    assertDraft(await many.run())
    assert.equal(many.sent.length, 12)
    const batch = { kind: "metadata", calls: metadata }
    const limited = fixture([batch, propose(complete)], { catalog: true, limits: { modelRequests: 2, toolCalls: 11 } })
    assertDraft(await limited.run())
    assert.equal(limited.sent.length, 2)
    assert.partialDeepStrictEqual(JSON.parse(limited.sent[1]!).progress, { remainingRequests: 1, remainingTools: 1 })
    const single = fixture([batch, propose(complete)], { catalog: true, limits: { modelRequests: 1 } })
    assert.match(assertClarification(await single.run()).text, /模型请求上限（1 次）/)
    assert.equal(single.sent.length, 1)
})

test("a batch with fresh metadata advances regardless of the order of empty pages", async () => {
    const empty = toolCall("list_datasets", { cursor: 100 })
    for (const calls of [[empty, describe], [describe, empty]]) {
        const task = fixture([{ kind: "metadata", calls }, propose(complete), finishDraft("r3")], { limits: { stallLimit: 1 } })
        assertDraft(await task.run())
    }
})

test("changing the cursor does not turn empty pages into progress", async () => {
    const pages = Array.from({ length: 10 }, (_, n) => toolCall("list_datasets", { cursor: n + 100 }))
    for (const stallLimit of [1, 2, 4]) {
        const empty = fixture(pages, { limits: { stallLimit } })
        assert.match(assertClarification(await empty.run()).text, /没有获得新的可用信息/)
        assert.equal(empty.sent.length, stallLimit)
    }
})

test("disabled AI repair explains the rejected property without replaying payloads", async () => {
    const task = fixture([describe, propose(incomplete)], { limits: { repairs: 0 } })
    const reply = assertClarification(await task.run())
    assert.match(reply.text, /标题/)
    assert.ok(!reply.text.includes(marker))
    assert.equal(task.sent.length, 2)
})

test("a missing control label is derived locally without another model correction", async () => {
    const controls = [{ id: "x", field, operator: "eq", valueType: "text" }]
    const unlabeled = { ...complete, components: [{ ...component, controls }] }
    const { run, sent } = fixture([describe, propose(unlabeled), finishDraft("r2")])
    const [table] = assertDraft(await run()).components
    assert.ok(table?.type === "table" && table.controls?.[0]?.label === field)
    assert.ok(sent.every(s => !JSON.parse(s).repair))
    assert.equal(sent.length, 3)
})

test("aggregate output repair is bounded to pure additions with unchanged read scope", async () => {
    const current = workspaceDocumentSchema.parse(complete)
    const task = assistantInput({ ...input, current })
    const add = (alias: string, patch = {}, layout = [{ type: "layout.update", componentId: "total", width: "half" }]) => toolCall("propose_workspace", {
        mode: "operations", presentation: "live", candidate: { operations: [
            { type: "query.add", query: { ...query, id: "new", fields: [alias], aggregates: [{ fn: "count", field, as: alias }], ...patch } },
            { type: "component.add", component: { type: "metric", title: "总数", id: "total", queryId: "new", field: alias }, beforeId: "c" },
            ...layout,
        ] },
    })
    const steps = [toolCall("describe_workspace", {}), describe, add(field)]
    const valid = fixture([...steps, add("amount")], { task })
    const [draft] = await valid.run()
    assert.ok(draft?.kind === "draft" && draft.document.components.length === 2)
    assert.ok(draft.document.version === 2 && draft.document.components[0]?.layout?.width === "half")
    for (const layout of [[], [{ type: "layout.update", componentId: "c", width: "half" }]]) {
        assertClarification(await fixture([...steps, add("amount", {}, layout)], { task }).run())
    }
    assert.equal(JSON.parse(valid.sent.at(-1)!).repair.issues[0].path.join("."), "queries.aggregates")
    for (const next of [add(field), add("amount", { filters: [{ field, operator: "eq", value: "private" }] }), propose({
        operations: [{ type: "component.remove", componentId: "c" }],
    }, "operations")]) {
        const invalid = fixture([...steps, next], { task })
        assertClarification(await invalid.run())
        assert.ok(invalid.sent.length === 4 || invalid.sent.length === 5 && JSON.parse(invalid.sent[4]!).validation.length)
        assert.ok(!invalid.sent.at(-1)!.includes("private"))
    }
})

test("a missing aggregate display can be completed once without changing the read plan or the first metric", async () => {
    const current = workspaceDocumentSchema.parse(complete)
    const task = assistantInput({ ...input, current })
    const add = (fill: boolean, placement = "start", patch = {}, first = "half") => toolCall("propose_workspace", {
        mode: "operations", presentation: "live", candidate: { placement, operations: [
            { type: "query.add", query: { ...query, id: "a", fields: ["total"], aggregates: [{ fn: "count", field, as: "total" }] } },
            { type: "query.add", query: { ...query, id: "b", fields: ["second"], aggregates: [{ fn: "max", field, as: "second" }], ...patch } },
            { type: "component.add", component: { type: "metric", title: "记录数", id: "one", queryId: "a", field: "total", layout: { width: first } } },
            ...(fill ? [{ type: "component.add", component: { type: "metric", title: "最大值", id: "two", queryId: "b", field: "second" } }] : []),
        ] },
    })
    const reads = [toolCall("describe_workspace", {}), describe]
    const steps = [...reads, add(false)]
    const fixed = fixture([...steps, add(true)], { task })
    const [draft] = await fixed.run()
    assert.ok(draft?.kind === "draft" && draft.document.version === 2)
    assert.deepEqual(draft.document.components.map((item) => item.id), ["one", "two", "c"])
    assert.deepEqual(draft.document.components[2], current.components[0])
    assert.deepEqual(JSON.parse(fixed.sent[3]!).repair.issues, [{ code: "invalid_document", path: ["components", "queryId"] }])
    assert.ok(!fixed.sent[3]!.includes("记录数"))
    for (const next of [add(false), add(true, "end"), add(true, "start", {}, "third"),
        add(true, "start", { filters: [{ field, operator: "eq", value: "private" }] })]) {
        const invalid = fixture([...steps, next], { task })
        assertClarification(await invalid.run())
        assert.ok(invalid.sent.length === 4 || invalid.sent.length === 5 && JSON.parse(invalid.sent[4]!).validation.length)
        assert.ok(!invalid.sent.at(-1)!.includes("private"))
    }
    const denied = fixture([...reads, add(false, "start", { table: "unobserved" })], { task })
    assertClarification(await denied.run())
    assert.equal(denied.sent.length, 4)
    assert.doesNotMatch(denied.sent.at(-1)!, /unobserved/)
    const fixedFilter = { filters: [{ field, operator: "eq", value: marker }] }
    const filtered = fixture([...reads, add(false, "start", fixedFilter), add(true, "start", fixedFilter)], { task })
    const [saved] = await filtered.run()
    assert.ok(saved?.kind === "draft")
    assert.deepEqual(saved.document.queries.find(q => q.id === "b")?.filters, fixedFilter.filters)
    assert.ok(!filtered.sent[3]!.includes(marker))
})

test("an authorized aggregate addition can fetch missing metadata once and revalidate the unchanged batch", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse(complete) })
    const addition = (patch: object) => toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: {
        placement: "start", operations: [
            { type: "query.add", query: { ...query, id: "totals", fields: ["people"],
                aggregates: [{ fn: "countDistinct", field, as: "people" }], ...patch } },
            { type: "component.add", component: { id: "total", type: "metric", title: "人数", queryId: "totals", field: "people" } },
        ],
    } })
    const inspect = toolCall("describe_workspace", {})
    const accepted = fixture([inspect, addition({})], { task })
    const events: string[] = []
    const [draft] = await accepted.run({ onToolEvent: ({ tool }) => events.push(tool) })
    assert.ok(draft?.kind === "draft" && draft.mode === "edit")
    assert.deepEqual(draft.document.queries[1]?.aggregates, [{ fn: "countDistinct", field, as: "people" }])
    assert.deepEqual(events, ["describe_workspace", "propose_workspace", "describe_dataset"], "local validation is not another tool call")
    assert.equal(accepted.sent.length, 2)
    const uncertain = fixture([inspect, addition({ filters: [{ field, operator: "ne", value: null }] })], { task })
    const [filtered] = await uncertain.run()
    assert.ok(filtered?.kind === "draft")
    assert.deepEqual(filtered.document.queries[1]?.filters, [{ field, operator: "ne", value: null }])
    for (const patch of [{ datasourceId: randomUUID() }, { table: "hidden" }, { aggregates: [{ fn: "countDistinct", field: "hidden", as: "people" }] }]) {
        const denied = fixture([inspect, addition(patch)], { task })
        const rejected: string[] = []
        assertClarification(await denied.run({ onToolEvent: ({ tool }) => rejected.push(tool) }))
        assert.deepEqual(rejected, ["describe_workspace", "propose_workspace"])
    }
})

test("a validated layout-only draft does not wait for a second model action or change its presentation", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse(complete) })
    const layout = propose({ operations: [{ type: "layout.update", componentId: "c", width: "half" }] }, "operations")
    const initial = fixture([toolCall("describe_workspace", {}), layout, propose(complete)], { task })
    const [draft] = await initial.run()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && !draft.presentation && draft.document.version === 2)
    assert.equal(draft.document.components[0]?.layout?.width, "half")
    assert.equal(initial.sent.length, 2)
})

test("a stalled capability read does not offer selection links from a different source", async () => {
    const other = randomUUID()
    const capability = toolCall("list_workspace_capabilities", { sourceId: other, category: "query" })
    const task = assistantInput({ ...input, datasourceIds: [id, other] })
    const { run } = fixture([describe, capability, capability, capability], { task })
    assert.deepEqual((await run()).map(({ kind }) => kind), ["question"])
})

test("a workspace edit cannot silently terminate as an exploratory standalone query", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse(complete) })
    const plan = { mode: "count", sourceId: id, tableName: table }
    const query = toolCall("query_dataset", plan)
    const steps = [toolCall("describe_workspace", {}), describe, query]
    const edit = toolCall("propose_workspace", { mode: "operations", presentation: "live", candidate: {
        operations: [{ type: "component.add", beforeId: "c", component: { id: "num", type: "count", title: "笔数", queryId: "q" } }],
    } })
    const fixed = fixture([...steps, edit], { task })
    const [draft] = await fixed.run()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.document.components.length === 2)
    assert.equal(JSON.parse(fixed.sent[3]!).checkDestination, true)
    assert.equal((await fixture([...steps, query], { task }).run())[0]?.kind, "question")
    const [independent] = await fixture([...steps, toolCall("query_dataset", { ...plan, independent: true })], { task }).run()
    assert.ok(independent?.kind === "draft" && independent.mode === "create")
})

test("an invalid edit decision gets a single reminder without forwarding the rejected blocks", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse(complete) })
    const question = { kind: "question", text: marker }
    const malformed = { kind: "finish", blocks: [question, question] }
    const steps = [toolCall("describe_workspace", {}), malformed]
    const retry = fixture([...steps, { kind: "finish", blocks: [{ kind: "question", text: "按哪种口径统计？" }] }], { task })
    assert.equal((await retry.run())[0]?.kind, "question")
    assert.ok(JSON.parse(retry.sent[2]!).missingStep)
    const last = JSON.parse(retry.sent[2]!)
    assert.equal(last.results.length, 1)
    assert.ok(!retry.sent[2]!.includes(marker))
    assertClarification(await fixture([...steps, malformed], { task }).run())
})

test("a presentation repair cannot replace an observed dataset or change a query", async () => {
    const otherTable = "other_" + randomUUID()
    const other = toolCall("describe_dataset", { sourceId: id, tableName: otherTable })
    for (const changed of [{ ...query, table: otherTable }, { ...query, limit: 10 }]) {
        const { run } = fixture([describe, other, propose(incomplete), propose({ ...complete, queries: [changed] }), finishDraft("r4")], { otherTable })
        assertClarification(await run())
    }
})

test("a presentation probe authorizes only the rejected property and never becomes the accepted result", async () => {
    const initial = { ...complete, components: [{ ...component, title: "" }] }
    const valid = fixture([describe, propose(initial), propose(complete), finishDraft("r3")])
    const [draft] = await valid.run()
    assert.ok(draft?.kind === "draft" && draft.document.components[0]?.title === component.title)
    const changed = { ...complete, components: [{ ...component, controls: [
        { id: "search", field, valueType: "text", operator: "eq", label: "检索" },
    ] }] }
    assertClarification(await fixture([describe, propose(initial), propose(changed), finishDraft("r3")]).run())

})
