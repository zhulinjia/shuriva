import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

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

function fixture(steps: unknown[], options: { otherTable?: string; drift?: boolean; size?: number; task?: typeof input } = {}) {
    const sent: string[] = []
    const log: unknown[] = []
    let reads = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: table, columns: [{ name: field, type: options.drift && reads++ ? "INTEGER" : "TEXT" }] },
                ...(options.otherTable ? [{ name: options.otherTable, columns: [{ name: field, type: "TEXT" }] }] : [])],
        }),
    }, () => ({
        async request(context, { beforeSend, tools, requireCall }) {
            if (context && typeof context === "object" && "repair" in context && context.repair) {
                assert.equal(requireCall, true)
                assert.deepEqual(Object.keys(tools), ["propose_workspace"])
            }
            const wire = JSON.stringify(context)
            beforeSend(options.size ?? Buffer.byteLength(wire))
            sent.push(wire)
            return steps[sent.length - 1]
        },
    }))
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
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
        assert.equal(sent.length, 3)
    }
})

test("an explicit unsupported document version cannot trigger a correction or become a draft", async () => {
    for (const version of [1, 3, "2", null]) {
        const { run, sent } = fixture([describe, propose({ ...complete, version }), propose(complete)])
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
        assert.equal(sent.length, 2)
    }
})

test("a missing version needs a fresh proposal with the current version", async () => {
    const { version, ...unversioned } = complete
    const { run, sent } = fixture([describe, propose(unversioned), propose(complete), finishDraft("r3")])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.version === version)
    assert.deepEqual(JSON.parse(sent[2]!).repair, { mode: "create", issues: [{ code: "invalid_document", path: ["version"] }] })
})

test("no correction on a forbidden binding, including when a required title is also empty", async () => {
    for (const doc of [complete, incomplete]) {
        const { run, sent } = fixture([describe, propose({ ...doc, queries: [{ ...query, fields: ["unknown"] }] })])
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
        assert.equal(sent.length, 2)
    }
})

test("a schema change, cancellation or cumulative transport budget can prevent a correction", async () => {
    const steps = [describe, propose(incomplete), propose(complete)]
    const altered = fixture(steps, { drift: true })
    await assert.rejects(altered.run(), { reason: "ai_source_scope_changed" })
    assert.equal(altered.sent.length, 2)
    const expensive = fixture(steps, { size: 500_000 })
    await assert.rejects(expensive.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(expensive.sent.length, 2)
    const stop = new AbortController()
    const cancelled = fixture(steps)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    await assert.rejects(cancelled.run(), { reason: "ai_invalid_workspace" })
    assert.equal(cancelled.sent.length, 3)
})

test("equivalent reads reuse a verified page, clarify on a stall and never replay tool arguments in diagnostics", async () => {
    const again = toolCall("describe_dataset", { tableName: table, sourceId: id, cursor: 0, relationCursor: 0 })
    const { run, sent, log } = fixture([describe, again, describe])
    const [evidence, question] = await run()
    assert.ok(evidence?.kind === "evidence" && evidence.ref === "r1" && evidence.rows[0]?.cells[0] === field)
    assert.ok(question?.kind === "question" && question.text.includes("字段"))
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
    const { sent, log, run } = fixture([edit, edit, describe, describe, edit, submit], { task })
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "季度统计")
    assert.deepEqual(draft.document.queries, current.queries)
    assert.equal(log.length, 4, "two read executions, one proposal and one usage record")
    const context = JSON.parse(sent[5]!)
    assert.deepEqual(context.progress, {
        completed: [{ tool: "describe_workspace", ref: "r1" }, { tool: "describe_dataset", ref: "r3" }],
        next: "operations", remainingTools: 6, remainingRequests: 4,
    })
    assert.deepEqual(context.reuse, { tool: "describe_workspace", ref: "r1" })
    assert.equal(context.results.length, 2)
})

test("equivalent catalog searches and alternating duplicates do not consume the rest of the turn", async () => {
    const catalog = toolCall("list_datasets", { sourceId: id, search: table })
    const same = toolCall("list_datasets", { cursor: 0, search: " " + table.toUpperCase() + " " })
    const { run, sent, log } = fixture([catalog, describe, same, describe, catalog, propose(complete)])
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
        await assert.rejects(fixture([describe, invalid]).run(), { reason: "ai_invalid_tool_call" })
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
    await assert.rejects(accepted.run(), { reason: "ai_no_progress" })
    const expensive = fixture([describe, describe, propose(complete)], { size: 500_000 })
    await assert.rejects(expensive.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(expensive.sent.length, 2)
})

test("eight tools leave exactly one send for finishing and no room for late repair", async () => {
    const lookups = Array.from({ length: 9 }, (_, cursor) => toolCall("list_datasets", { cursor }))
    const exhausted = fixture(lookups)
    await assert.rejects(exhausted.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(exhausted.sent.length, 9)
    const late = fixture([describe, ...lookups.slice(0, 6), propose(incomplete)])
    await assert.rejects(late.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(late.sent.length, 8)
})

test("a missing control label can be corrected but no other call may follow a successful correction", async () => {
    const controls = [{ id: "x", field, operator: "eq", valueType: "text" }]
    const unlabeled = { ...complete, components: [{ ...component, controls }] }
    const fixed = { ...complete, components: [{ ...component, controls: [{ ...controls[0], label: "筛选" }] }] }
    const { run, sent } = fixture([describe, propose(unlabeled), propose(fixed), describe])
    await assert.rejects(run(), { reason: "ai_invalid_workspace" })
    assert.deepEqual(JSON.parse(sent[2]!).repair.issues[0].path, ["components", 0, "controls", 0, "label"])
    assert.equal(sent.length, 4)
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
        await assert.rejects(fixture([...steps, add("amount", {}, layout)], { task }).run(), { reason: "ai_invalid_workspace" })
    }
    assert.equal(JSON.parse(valid.sent.at(-1)!).repair.issues[0].path.join("."), "queries.aggregates")
    for (const next of [add(field), add("amount", { filters: [{ field, operator: "eq", value: "private" }] }), propose({
        operations: [{ type: "component.remove", componentId: "c" }],
    }, "operations")]) {
        const invalid = fixture([...steps, next], { task })
        await assert.rejects(invalid.run(), { reason: "ai_invalid_workspace" })
        assert.equal(invalid.sent.length, 4)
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
        await assert.rejects(invalid.run(), { reason: "ai_invalid_workspace" })
        assert.equal(invalid.sent.length, 4)
    }
    const denied = fixture([...reads, add(false, "start", { table: "unobserved" })], { task })
    await assert.rejects(denied.run(), { reason: "ai_invalid_workspace" })
    assert.equal(denied.sent.length, 3)
    const uncertain = fixture([...reads, add(false, "start", { filters: [{ field, operator: "eq", value: marker }] })], { task })
    const [question] = await uncertain.run()
    assert.ok(question?.kind === "question" && question.text.includes(field) && !question.text.includes(marker))
    assert.ok(!question.text.includes("准备新增"))
    assert.equal(uncertain.sent.length, 3)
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
    assert.deepEqual(events, ["describe_workspace", "propose_workspace", "describe_dataset", "propose_workspace"])
    assert.equal(accepted.sent.length, 2)
    const uncertain = fixture([inspect, addition({ filters: [{ field, operator: "ne", value: null }] })], { task })
    const [question] = await uncertain.run()
    assert.ok(question?.kind === "question" && question.text.includes("新增 1 个指标"))
    for (const patch of [{ datasourceId: randomUUID() }, { table: "hidden" }, { aggregates: [{ fn: "countDistinct", field: "hidden", as: "people" }] }]) {
        const denied = fixture([inspect, addition(patch)], { task })
        const rejected: string[] = []
        await assert.rejects(denied.run({ onToolEvent: ({ tool }) => rejected.push(tool) }), { reason: "ai_invalid_workspace" })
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
    await assert.rejects(fixture([...steps, malformed], { task }).run(), { reason: "ai_invalid_response" })
})

test("a presentation repair cannot replace an observed dataset or change a query", async () => {
    const otherTable = "other_" + randomUUID()
    const other = toolCall("describe_dataset", { sourceId: id, tableName: otherTable })
    for (const changed of [{ ...query, table: otherTable }, { ...query, limit: 10 }]) {
        const { run } = fixture([describe, other, propose(incomplete), propose({ ...complete, queries: [changed] }), finishDraft("r4")], { otherTable })
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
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
    await assert.rejects(fixture([describe, propose(initial), propose(changed), finishDraft("r3")]).run(),
        { reason: "ai_invalid_workspace" })
})
