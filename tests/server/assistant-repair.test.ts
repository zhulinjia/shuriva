import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { fixturePrepareRead, fixtureSchema, assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "表_" + randomUUID()
const field = "字段_" + randomUUID()
const marker = "never-replay-" + randomUUID()
const input = assistantInput({ instruction: "让我查看列表", datasourceIds: [id] })
const describe = toolCall("describe_dataset", { sourceId: id, tableName: table })
const query = { id: "q", datasourceId: id, sql: `SELECT "${field}" FROM "${table}"` }
const component = { id: "c", type: "table", title: "明细", queryId: "q" }
const incomplete = { version: 3, title: "", queries: [query], components: [component], description: marker }
const complete = { ...incomplete, title: "列表", description: "" }
const propose = (candidate: object, mode = "create") => toolCall("propose_workspace", mode === "operations" ? candidate : { [mode]: proposalDocument(candidate) })

const fix = (path:(string|number)[],value:unknown) => toolCall("repair_proposal",{revision:1,edits:[{op:"set",path:["candidate",...path],value}]})
function fixture(steps: unknown[], options: { limits?: Partial<typeof defaultAssistantLimits>; catalog?: boolean; otherTable?: string; drift?: boolean; size?: number; task?: typeof input } = {}) {
    const sent: string[] = []
    const log: unknown[] = []
    let reads = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
        prepareRead: fixturePrepareRead,
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({
            warnings: [],
            tables: [{ name: table, columns: [{ name: field, type: options.drift && reads++ ? "INTEGER" : "TEXT" }] },
                ...(options.catalog ? Array.from({ length: 9 }, (_, i) => ({ name: "catalog_" + i, columns: [{ name: field, type: "TEXT" }] })) : []),
                ...(options.otherTable ? [{ name: options.otherTable, columns: [{ name: field, type: "TEXT" }] }] : [])],
        }),
    }, () => ({
        async request(context, { beforeSend, tools }) {
            if (context && typeof context === "object" && "revision" in context && Object.keys(tools).length) {
                assert.ok("correction" in context && !tools.replan && tools.describe_dataset)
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

test("a static workspace check charges the resolved input and keeps the rejected proposal revision intact", async () => {
    const inspect = toolCall("check_workspace", { create: proposalDocument(complete) })
    const retained = fixture([describe, propose(incomplete), inspect, fix(["title"], complete.title)])
    assert.equal(assertDraft(await retained.run()).title, complete.title)
    assert.deepEqual(JSON.parse(retained.sent[3]!).workspaceCheck, { consistent: true })
    assert.ok(!retained.sent[3]!.includes(marker))

    const short = toolCall("check_workspace", { create: {
        queries: [{ sql: query.sql }], components: [{ type: "table" }],
    } })
    const size = Buffer.byteLength(JSON.stringify(short.args))
    const limited = fixture([describe, short, propose(complete)], { limits: { toolInputBytes: size } })
    assert.ok(!(await limited.run()).some(block => block.kind === "draft"))
    assert.equal(limited.sent.filter(wire => JSON.parse(wire).workspaceCheck).length, 0)
    assert.ok(limited.sent.length >= 2)
})

test("a single checked correction keeps verified facts and never replays failed input or raw errors", async () => {
    const { run, sent, log } = fixture([describe, propose(incomplete), fix(["title"],complete.title)])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "列表")
    assert.equal(sent.length, 3)
    assert.ok(!JSON.stringify({ sent, log }).includes(marker))
    const corrected = JSON.parse(sent[2]!)
    assert.deepEqual(corrected.editable, [["candidate", "title"]])
    assert.deepEqual(corrected.results.map((r: { ref: string }) => r.ref), ["r1"])
    assert.ok(sent[2]!.includes(field))
    assert.deepEqual(log.at(-1), {
        requests: 3, bytes: sent.reduce((sum, item) => sum + Buffer.byteLength(item), 0), repair: "accepted",
    })
})

test("invalid full submissions and unrelated reads are not delivery receipts", async () => {
    for (const next of [propose(incomplete), propose(complete, "replace"), describe, finishDraft("r1")]) {
        const { run, sent } = fixture([describe, propose(incomplete), next],{limits:{modelRequests:3}})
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
    for (const blocks of [[question, question], [{ kind: "question", text: "x".repeat(321) }]]) {
        const invalid = fixture([describe, propose(incomplete), { kind: "finish", blocks }], {limits:{repairs:1}})
        const answer = assertClarification(await invalid.run())
        assert.ok(!answer.text.includes(marker) && !answer.text.includes("queryId"))
        assert.equal(invalid.sent.length, 4)
        assert.equal(JSON.parse(invalid.sent[3]!).purpose, "explain_failure")
    }
})

test("unsupported versions are rejected without coercion and a fresh valid submission may pass", async () => {
    for (const version of [1, 2, 4, "3", null]) {
        const { run, sent } = fixture([describe, toolCall("propose_workspace", {create:{ ...complete, version }}), propose(complete)],{limits:{repairs:1}})
        assert.equal(assertDraft(await run()).version, complete.version)
        assert.equal(sent.length, 3)
        assert.match(JSON.stringify(JSON.parse(sent[2]!).validation),/version/)
        assert.deepEqual(JSON.parse(sent[2]!).editable??[], [])
    }
})

test("the server supplies the document version without another submission", async () => {
    const { version, ...unversioned } = complete
    const { run, sent } = fixture([describe, propose(unversioned), fix(["version"],version), finishDraft("r3")])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.version === version)
    assert.equal(sent.length,2)
})

test("a forbidden binding cannot use presentation correction or disclose the rejected field", async () => {
    for (const doc of [complete, incomplete]) {
        const { run, sent } = fixture([describe, propose({ ...doc, queries: [{ ...query, fields: ["unknown_private_column"] }] })],{limits:{modelRequests:3}})
        assertClarification(await run())
        assert.equal(sent.length, 3)
        assert.ok(JSON.parse(sent[2]!).validation.length)
        assert.doesNotMatch(sent[2]!, /unknown_private_column/)
    }
})

test("a schema change, cancellation or cumulative transport budget can prevent a correction", async () => {
    const steps = [describe, propose(incomplete), fix(["title"],complete.title)]
    const altered = fixture(steps, { drift: true })
    await assert.rejects(altered.run(), { reason: "ai_source_scope_changed" })
    assert.equal(altered.sent.length, 2)
    const expensive = fixture(steps, { size: 500_000, limits: { requestKiB: 1024 } })
    assertClarification(await expensive.run())
    assert.equal(expensive.sent.length, 2)
    const stop = new AbortController()
    const cancelled = fixture(steps)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    assert.equal(cancelled.sent.length, 2)
    const retry = fixture(steps)
    assert.equal(assertDraft(await retry.run()).title, complete.title)
    assert.ok(JSON.parse(retry.sent[2]!).validation.length)
})

test("equivalent reads reuse a verified page, clarify on a stall and never replay tool arguments in diagnostics", async () => {
    const again = toolCall("describe_dataset", { tableName: table, sourceId: id, cursor: 0, relationCursor: 0 })
    const { run, sent, log } = fixture([describe, again, describe, again])
    const [evidence, question] = await run()
    assert.ok(evidence?.kind === "evidence" && evidence.ref === "r1" && evidence.rows[0]?.cells[0] === field)
    assert.ok(question?.kind === "question" && question.blocked === "repeat_read")
    assert.match(question.text, /结构|字段/)
    assert.match(question.text, /没有生成可运行的查询/)
    assert.equal(sent.length, 5)
    assert.partialDeepStrictEqual(JSON.parse(sent[3]!), { progress: { lookupStalled: true } })
    assert.partialDeepStrictEqual(JSON.parse(sent[4]!), { purpose: "explain_failure",
        readSummary: { executed: 1, cached: 3, stalled: [{ tool: "describe_dataset", detail: "same_request" }] } })
    assert.deepEqual(JSON.parse(sent[2]!).reuse, { tool: "describe_dataset", ref: "r1" })
    assert.equal(log.length, 2)
    assert.deepEqual(log.at(-1), {
        requests: 5, bytes: sent.reduce((sum, item) => sum + Buffer.byteLength(item), 0), repair: "attempted",
        readDecisions: [
            { tool: "describe_dataset", ref: "r1", action: "reuse", cached: true, detail: "same_request" },
            { tool: "describe_dataset", ref: "r1", action: "reuse", cached: true, detail: "same_request" },
            { tool: "describe_dataset", ref: "r1", action: "stalled", cached: true, detail: "same_request" },
        ],
    })
    for (const secret of [id, table, field]) assert.ok(!JSON.stringify(log).includes(secret))
    const recovered = fixture([describe, again, propose(complete), finishDraft("r3")])
    assert.equal((await recovered.run())[0]?.kind, "draft")
    assert.equal(recovered.sent.length, 3)
    assert.equal(JSON.parse(recovered.sent[2]!).reuse.ref, "r1")
    const stale = fixture([describe, again, propose(complete)], { drift: true })
    await assert.rejects(stale.run(), { reason: "ai_source_scope_changed" })
    assert.equal(stale.sent.length, 2)
    const accepted = fixture([describe, propose(complete), propose(complete)])
    assert.equal((await accepted.run())[0]?.kind, "draft")
    assert.equal(accepted.log.length, 3)
    const corrected = fixture([describe, propose(incomplete), fix(["title"],complete.title), propose(complete)])
    assert.equal((await corrected.run())[0]?.kind, "draft")
    assert.equal(corrected.sent.length, 3)
})

test("independent repeats and fresh evidence can lead to one atomic edit without resending the workspace", async () => {
    const current = workspaceDocumentSchema.parse({ ...complete, queries: [{ operation: queryOperation, ...query, table, fields: [field] }] })
    const task = assistantInput({ instruction: "把工作台改名为季度统计", datasourceIds: [id], current })
    const edit = toolCall("describe_workspace", {})
    const submit = toolCall("propose_workspace", { operations: [{ type: "workspace.rename", title: "季度统计" }] })
    const { sent, log, run } = fixture([edit, edit, describe, describe, edit, submit], { task, limits: { stallLimit: 3 } })
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "季度统计")
    assert.deepEqual(draft.document.queries, current.queries)
    assert.equal(log.length, 4, "two read executions, one proposal and one usage record")
    const context = JSON.parse(sent[5]!)
    assert.ok(Number.isInteger(context.progress.remainingMs) && context.progress.remainingMs > 0 &&
        context.progress.remainingMs <= defaultAssistantLimits.timeoutSeconds * 1000)
    assert.deepEqual(context.progress, {
        remainingBytes: defaultAssistantLimits.requestKiB * 1024 - sent.slice(0, 5).reduce((sum, wire) => sum + Buffer.byteLength(wire), 0),
        remainingMs: context.progress.remainingMs,
        next: "use_results", repeatRisk: true,
    })
    assert.deepEqual(context.reuse, { tool: "describe_workspace", ref: "r1" })
    assert.equal(context.results.length, 2)
})

test("equivalent catalog searches and alternating duplicates do not consume the rest of the turn", async () => {
    const catalog = toolCall("list_datasets", { sourceId: id, search: table })
    const same = toolCall("list_datasets", { cursor: 0, search: " " + table.toUpperCase() + " " })
    // Include room for the system and tool envelope so neither small page is
    // folded. This case tests identical lookups, not restoring a deferred page.
    const { run, sent, log } = fixture([catalog, describe, same, describe, catalog, same, propose(complete)],
        { size: 40 * 1024, limits: { stallLimit: 3 } })
    const [evidence, question] = await run()
    assert.ok(evidence?.kind === "evidence" && evidence.ref === "r1" && evidence.rows[0]?.objectRef)
    assert.equal(JSON.parse(sent[5]!).progress.lookupStalled, true)
    assert.equal(question?.kind, "question")
    assert.equal(sent.length, 7)
    assert.equal(JSON.parse(sent.at(-1)!).purpose, "explain_failure")
    assert.equal(log.length, 3)
    const miss = toolCall("list_datasets", { search: "nonexistent" })
    const cached = fixture([toolCall("list_datasets", {}), miss, miss, describe, propose(complete), finishDraft("r5")])
    assertDraft(await cached.run())
    assert.deepEqual(JSON.parse(cached.sent[3]!).reuse, { tool: "list_datasets", ref: "r2" })
    assert.equal(cached.log.length, 5, "the scoped catalog was already verified")
    const progressed = fixture([miss, describe, miss, propose(complete), finishDraft("r4")])
    assert.equal((await progressed.run())[0]?.kind, "draft")
    assert.equal(progressed.log.length, 4)
})

test("reusing a read never carries observations or reminder state into another turn", async () => {
    const steps = [describe, describe, describe, describe, { kind: "finish", blocks: [] }]
    const { run, sent, log } = fixture([...steps, ...steps])
    const [first] = await run()
    const [second] = await run({ session: "other-session" })
    assert.ok(first?.kind === "evidence" && second?.kind === "evidence")
    assert.notEqual(first.objectRef, second.objectRef)
    assert.deepEqual(JSON.parse(sent[5]!).results, [])
    assert.equal(JSON.parse(sent[5]!).progress, undefined)
    assert.equal(JSON.parse(sent[7]!).reuse.ref, "r1")
    for (const index of [4, 9]) assert.partialDeepStrictEqual(JSON.parse(sent[index]!), { purpose: "explain_failure",
        readSummary: { executed: 1, cached: 3 } })
    assert.equal(log.length, 4)
})

test("reuse never broadens scope, bypasses invalid input, merges distinct pages, or spends extra requests", async () => {
    for (const other of [{ sourceId: randomUUID() }, { tableName: table + " " }, { field }, { cursor: -1 }]) {
        const invalid = toolCall("describe_dataset", { sourceId: id, tableName: table, ...other })
        assertClarification(await fixture([describe, invalid]).run())
    }
    const next = (cursor: number, relationCursor: number) => toolCall("describe_dataset", { sourceId: id, tableName: table, cursor, relationCursor })
    const pages = fixture([describe, next(1, 0), next(0, 1), describe, propose(complete), finishDraft("r5")], { limits: { stallLimit: 4 } })
    assert.equal((await pages.run())[0]?.kind, "draft")
    assert.equal(JSON.parse(pages.sent[4]!).results.length, 2)
    assert.equal(JSON.parse(pages.sent[3]!).reuse.ref, "r1")
    const repeated = fixture([describe, next(0, 1), next(0, 2), propose(complete)])
    assertDraft(await repeated.run())
    assert.equal(repeated.sent.length, 4)
    assert.partialDeepStrictEqual(JSON.parse(repeated.sent.at(-1)!), { progress: { lookupStalled: true } })
    const stop = new AbortController()
    const cancelled = fixture([describe, describe, propose(complete)])
    await assert.rejects(cancelled.run({
        signal: stop.signal,
        assertCurrent() { if (cancelled.sent.length === 2) stop.abort() },
    }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    const accepted = fixture([describe, propose(complete), describe, describe])
    assertDraft(await accepted.run())
    const expensive = fixture([describe, describe, propose(complete)], { size: 500_000, limits: { requestKiB: 1024 } })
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
    assert.equal(late.sent.length, 9)
    assert.partialDeepStrictEqual(JSON.parse(late.sent[8]!), { purpose: "explain_failure", stopped: "tools" })
})

test("automatic calls can exceed eight tools and nine sends, batches use one request and local delivery costs none", async () => {
    const metadata = [describe, ...Array.from({ length: 9 }, (_, i) =>
        toolCall("list_datasets", { search: "catalog_" + i }))]
    const many = fixture([...metadata, propose(complete), finishDraft("r11")], { catalog: true })
    assertDraft(await many.run())
    assert.equal(many.sent.length, 11)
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
        const notice = assertClarification(await empty.run())
        assert.equal(notice.blocked, "no_progress")
        assert.match(notice.text, /翻页/)
        assert.equal(empty.sent.length, stallLimit + 1)
        assert.partialDeepStrictEqual(JSON.parse(empty.sent.at(-1)!), { purpose: "explain_failure",
            readSummary: { executed: stallLimit, cached: 0 } })
    }
})

test("disabled AI repair explains the rejected property without replaying payloads", async () => {
    const task = fixture([describe, propose(incomplete)], { limits: { repairs: 0 } })
    const reply = assertClarification(await task.run())
    assert.match(reply.text, /标题.*字符数/)
    assert.ok(!reply.text.includes(marker))
    assert.equal(task.sent.length, 3)
    assert.equal(JSON.parse(task.sent[2]!).purpose, "explain_failure")
})

test("a missing control label is derived locally without another model correction", async () => {
    const controls = [{ id: "x", field, operator: "eq" }]
    const unlabeled = { ...complete, components: [{ ...component, controls }] }
    const { run, sent } = fixture([describe, propose(unlabeled), finishDraft("r2")])
    const [table] = assertDraft(await run()).components
    assert.ok(table?.type === "table" && table.controls?.[0]?.label === field)
    assert.ok(sent.every(s => !JSON.parse(s).repair))
    assert.equal(sent.length, 2)
})

test("a validated layout-only draft does not wait for a second model action or change its presentation", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse({ ...complete, queries: [{ operation: queryOperation, ...query, table, fields: [field] }] }) })
    const layout = propose({ operations: [{ type: "layout.patch", nodeId: "c", changes: { weight: 2 } }] }, "operations")
    const initial = fixture([toolCall("describe_workspace", {}), layout, propose(complete)], { task })
    const [draft] = await initial.run()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.presentation==="live" && draft.document.version === 3)
    assert.equal(draft.document.layout?.children[0]?.weight, 2)
    assert.equal(initial.sent.length, 2)
})

test("a stalled capability read does not offer selection links from a different source", async () => {
    const other = randomUUID()
    const capability = toolCall("list_workspace_capabilities", { sourceId: other, category: "query" })
    const task = assistantInput({ ...input, datasourceIds: [id, other] })
    const { run } = fixture([describe, capability, capability, capability], { task })
    assert.deepEqual((await run()).map(({ kind }) => kind), ["question"])
})

test("the submitted destination owns delivery even after workspace inspection", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse({ ...complete, queries: [{ operation: queryOperation, ...query, table, fields: [field] }] }) })
    const create = toolCall("propose_workspace", { create: { queries: [{ datasourceId: id, sql: query.sql }], components: [{ type: "table" }] } })
    const steps = [toolCall("describe_workspace", {}), describe]
    const edit = toolCall("propose_workspace", { operations: [{ type: "component.add", beforeId: "c", component: { id: "num", type: "count", title: "笔数", queryId: "q" } }] })
    const fixed = fixture([...steps, edit], { task })
    const [draft] = await fixed.run()
    assert.ok(draft?.kind === "draft" && draft.mode === "edit" && draft.document.components.length === 2)
    const [fresh] = await fixture([...steps, create], { task }).run()
    assert.ok(fresh?.kind === "draft" && fresh.mode === "create")
    const [independent] = await fixture([...steps, toolCall("propose_sql", { sourceId: id, sql: query.sql, destination: "query" })], { task }).run()
    assert.ok(independent?.kind === "sql" && independent.sql === query.sql)
})

test("an invalid edit decision gets a single reminder without forwarding the rejected blocks", async () => {
    const task = assistantInput({ ...input, current: workspaceDocumentSchema.parse({ ...complete, queries: [{ operation: queryOperation, ...query, table, fields: [field] }] }) })
    const question = { kind: "question", text: marker }
    const malformed = { kind: "finish", blocks: [question, question] }
    const steps = [toolCall("describe_workspace", {}), malformed]
    const retry = fixture([...steps, { kind: "finish", blocks: [{ kind: "question", text: "按哪种口径统计？" }] }], { task })
    assert.equal((await retry.run())[0]?.kind, "question")
    assert.ok(JSON.parse(retry.sent[2]!).validation?.length)
    const last = JSON.parse(retry.sent[2]!)
    assert.equal(last.results.length, 1)
    assert.ok(!retry.sent[2]!.includes(marker))
    assertClarification(await fixture([...steps, malformed], { task }).run())
})

test("only a full submission may change a query and the new binding must independently pass validation", async () => {
    const otherTable = "other_" + randomUUID()
    const other = toolCall("describe_dataset", { sourceId: id, tableName: otherTable })
    const prefix = [describe, other, propose(incomplete)]
    const wrong = { ...query, operation: queryOperation, table: otherTable }
    const bad = fixture([...prefix, propose({ ...complete, queries: [wrong] })], { otherTable, limits: { repairs: 1 } })
    assertClarification(await bad.run())
    const injected = fixture([...prefix, fix(["queries", 0, "limit"], 10)], { otherTable, limits: { repairs: 1 } })
    assertClarification(await injected.run())
    const checked = fixture([...prefix, propose({ ...complete, queries: [{ ...query, limit: 10 }] })], { otherTable })
    assert.equal(assertDraft(await checked.run()).queries[0]?.limit, 10)
})

test("partial correction preserves the remaining properties and a full submission rebinds its controls", async () => {
    const initial = { ...complete, components: [{ ...component, title: "" }] }
    const valid = fixture([describe, propose(initial), fix(["components",0,"title"],component.title), finishDraft("r3")])
    const [draft] = await valid.run()
    assert.ok(draft?.kind === "draft" && draft.document.components[0]?.title === component.title)
    const changed = { ...complete, components: [{ ...component, controls: [
        { id: "search", field, operator: "eq", label: "检索" },
    ] }] }
    const fresh = fixture([describe, propose(initial), propose(changed)])
    assert.partialDeepStrictEqual(assertDraft(await fresh.run()).components[0], { controls: [{ field, operator: "eq" }] })
    assert.equal(fresh.sent.length, 3)
})
