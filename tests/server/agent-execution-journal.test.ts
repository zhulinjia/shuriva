import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ExecutionJournal } from "../../server/ai/execution-journal.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { ServiceError } from "../../server/errors.js"
import { workspaceCheckTools } from "../../server/ai/workspace-check.js"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { agentLogEntrySchema, type AgentLogStep } from "../../shared/schemas/agent-log.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { assertDraft, assistantInput, readProposal, scriptedReads, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const input = assistantInput({ instruction: "创建异常记录 dashboard", datasourceIds: [sourceId] })

test("failed requests retain a safe registered error once without the provider response", () => {
    const events: AgentLogStep[] = []
    const journal = new ExecutionJournal(input, event => { if (event) events.push(event) })
    const error = new ServiceError("upstream_failure", "private-driver-payload", "ai_timeout")
    journal.failure("model", error)
    journal.failure("turn", error)
    journal.failure("turn", new Error("private-driver-payload"))
    assert.equal(events.length, 1)
    assert.match(JSON.stringify(events), /ai_timeout/)
    assert.doesNotMatch(JSON.stringify(events), /private-driver-payload/)
})

test("a failed binding, projected feedback, local repair and actual draft form one ordered execution", async t => {
    const details: AgentLogStep[] = []
    let saved: AssistantTrace | undefined
    let seq = 0
    const diagnostics = new TurnDiagnostics(undefined, report => { saved = report }, {
        beginTrace() {},
        appendTrace(_id, entry) {
            assert.equal(entry.seq, ++seq)
            const { event } = agentLogEntrySchema.parse(entry)
            if (event.kind === "detail") {
                assert.notEqual(event.category, "archive")
                if (event.category !== "archive") details.push(event)
            }
        },
    })
    t.after(() => diagnostics.dispose())
    const timeline = diagnostics.track(input, randomUUID())
    const { assistant, requests } = scriptedReads(sourceId, [
        toolCall("describe_dataset", { sourceId, tableName: "events" }),
        toolCall("propose_workspace", { create: { title: "异常业务",
            queries: [{ id: "totals", datasourceId: sourceId, sql: "SELECT COUNT(*) AS qty FROM events" }],
            components: [{ id: "card", title: "计数", type: "count", queryId: "totals" }] } }),
        toolCall("repair_proposal", { revision: 1, edits: [{ op: "apply_binding", option: 0 }] }),
    ])
    const blocks = await assistant.turn(input, { ...turnOptions, record: timeline.record, journal: timeline.journal })
    const doc = assertDraft(blocks)
    assert.equal(doc.components[0]?.type, "metric")
    timeline.complete({ requestId: input.requestId, traceId: randomUUID(), blocks })
    assert.equal(saved?.incomplete, false)
    assert.doesNotMatch(JSON.stringify(saved), /dashboard|:"events"|qty|totals/)
    const contexts = details.filter(event => event.category === "context")
    assert.equal(contexts.length, requests.length)
    assert.partialDeepStrictEqual(contexts[0]?.data, { protocol: "adapter", context: { instruction: input.instruction } })
    assert.ok(details.some(event => event.category === "diagnostic" && event.modelCall === 2 && event.data.source === "execution"))
    assert.match(JSON.stringify(contexts[2]?.data.context), /"validation".*"binding"/s)
    assert.match(JSON.stringify(contexts[2]?.data.context), /"kind":"count_aggregate"/)
    assert.partialDeepStrictEqual(contexts[2]?.data.feedback, { origin: "adapter", issues: 1 })
    const repair = details.find(event => event.category === "changes" && event.data.origin === "repair")
    assert.equal(repair?.modelCall, 3)
    assert.equal(repair?.data.previousCall, 2)
    const changes = repair?.data.changes
    assert.ok(Array.isArray(changes) && changes.some(change => typeof change === "object" && change &&
        "before" in change && change.before === "count" && "after" in change && change.after === "metric"))
    assert.ok(details.some(event => event.category === "changes" && event.data.origin === "draft"))
    assert.equal(details.at(-1)?.category, "outcome")
    assert.partialDeepStrictEqual(details.at(-1)?.data, { draftGenerated: true, previewAvailable: true,
        submissions: [{ tool: "propose_workspace", failed: 1, passed: 1 }] })
    assert.doesNotMatch(JSON.stringify(details), /SELECT COUNT|test-session|FROM events/)
})

test("repair compares submitted component bindings without exposing identifiers", () => {
    const steps: AgentLogStep[] = []
    const journal = new ExecutionJournal(input, event => { if (event) steps.push(event) })
    const proposal = (id: string) => ({ kind: "call" as const, tool: "propose_workspace",
        args: { create: { components: [{ id: "table", type: "table", queryId: id }] } } })
    const corrected = proposal("private-corrected")
    journal.repair({}, proposal("private-before"), corrected, 1)
    const changes = steps[0]!.data.changes
    assert.ok(Array.isArray(changes) && changes.length === 1)
    assert.partialDeepStrictEqual(changes[0], { path: ["create", "components", 0, "queryId"] })
    assert.doesNotMatch(JSON.stringify(steps), /private-/)
})

test("the execution log records the actual sort proposal without certifying its business meaning", async () => {
    const events: AgentLogStep[] = []
    const task = { ...input, instruction: "按金额从高到低展示记录" }
    const proposal = (direction: string) => readProposal(sourceId, "SELECT id, amount FROM events ORDER BY amount " + direction,
        [{ id: "private-table", type: "table", queryId: "q", title: "事件" }])
    const { assistant, requests } = scriptedReads(sourceId, [
        toolCall("describe_dataset", { sourceId, tableName: "events" }), proposal("ASC"),
    ])
    const journal = new ExecutionJournal(task, event => { if (event) events.push(event) })
    const draft = assertDraft(await assistant.turn(task, { ...turnOptions, journal }))
    assert.match(draft.queries[0]!.sql!, /ASC/)
    assert.equal(requests.length, 2)
    assert.ok(!events.some(event => String(event.category) === "acceptance"))
    assert.partialDeepStrictEqual(events.at(-1)?.data, { previewAvailable: true,
        submissions: [{ tool: "propose_workspace", passed: 1, failed: 0 }] })
    assert.doesNotMatch(JSON.stringify(events), /private-table|SELECT id|FROM events/)
})

test("validation feedback is linked only to its final dispatched request", () => {
    const steps: AgentLogStep[] = []
    const journal = new ExecutionJournal(input, event => { if (event) steps.push(event) })
    const state = {}
    const request = { validation: [{ code: "invalid_input", tool: "propose_workspace", path: ["mode"] }] }
    const first = journal.request(state, "step", request, {})
    assert.equal(steps.length, 0)
    const envelope = { protocol: "native", tools: [], system: "test" }
    first.onPresentation({ ...envelope, prompt: "{}" })
    first.adapter()
    assert.equal(steps.length, 1)
    assert.equal(steps[0]?.data.feedback, undefined)
    journal.request(state, "step", {}, {}).onPresentation({ ...envelope, prompt: JSON.stringify(request) })
    assert.equal(steps[1]?.modelCall, 2)
    assert.deepEqual(steps[1]?.data.feedback, { origin: "dispatch", issues: 1 })
    assert.partialDeepStrictEqual(steps[1]?.data.context, request)
    journal.request({ ...state, privateContext: true }, "step", request, {}).onPresentation({
        ...envelope, prompt: JSON.stringify(request),
    })
    assert.deepEqual(steps[2]?.data, { isolated: true, purpose: "step" })
    assert.doesNotMatch(JSON.stringify(steps), /private-/)
})

for (const provider of ["deepseek", "custom", "anthropic"] as const) {
    test(provider + " records the actual published contract and final prompt only on authorized dispatch", async t => {
        const details: AgentLogStep[] = []
        const journal = new ExecutionJournal(input, event => { if (event) details.push(event) })
        const model = new ConfiguredWorkspaceModel({ provider, model: "test", baseUrl: "https://mock.invalid", apiKey: "private-key" })
        let wire: { tools?: unknown; output_config?: { format: unknown }; response_format?: unknown } | undefined
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            wire = JSON.parse(String(init.body))
            return Response.json({ error: { message: "private-provider-detail" } }, { status: 429 })
        })
        const context = { instruction: input.instruction, workingMemory: { focus: ["r1"] }, password: "private-secret" }
        const { onPresentation } = journal.request({}, "step", context, workspaceCheckTools)
        const options = { tools: workspaceCheckTools, allowFinish: false, signal: new AbortController().signal,
            onDispatch() {}, onPresentation }
        await assert.rejects(model.request(context, { ...options, beforeSend() { throw Error("budget") } }))
        assert.equal(details.length, 0)
        await assert.rejects(model.request(context, { ...options, beforeSend() {} }))
        assert.equal(details.length, 1)
        assert.ok(wire)
        const data = details[0]!.data
        assert.deepEqual(data.tools, wire.tools ?? wire.output_config?.format ?? wire.response_format ?? [])
        assert.ok(data.system)
        assert.partialDeepStrictEqual(data.context, { instruction: input.instruction })
        assert.match(JSON.stringify(data), /check_workspace/)
        assert.doesNotMatch(JSON.stringify(data), /private-|mock\.invalid/)
    })
}

test("private specialist calls, unrecognized keys, inline credentials, dates and literals never become readable details", () => {
    const details: AgentLogStep[] = []
    const journal = new ExecutionJournal(input, event => { if (event) details.push(event) })
    journal.request({}, "specialist", { samples: ["private-sample"] }, {}).adapter()
    journal.submission({}, { tool: "unregistered", args: { text: "private-sample" } }, true)
    journal.diagnostic({}, "decision", [{ reason: "private-sample" }])
    assert.ok(details.every(event => event.data.isolated === true))
    journal.request({}, "step", { instruction: "查客户 123456 的记录", dialogueRef: "private-ref",
        text: "UPDATE t SET c=2", title: "Bearer private-access", source: "private-source",
        calendar: { year: 2026 }, "private-dynamic-key": "private-text",
        headers: { count: 78901 }, samples: [{ index: 78901 }],
        parameters: { secret: "private-text" }, filters: [{ value: "private-filter" }] }, {}).adapter()
    journal.submission({}, { tool: "inspect_field", args: { text: "private-sample" } })
    journal.submission({}, { tool: "validate_query", args: { sql: "select private-literal", secret: "private-secret" } })
    journal.submission({}, { tool: "propose_workspace", args: { differences: [{ property: "exact", expected: 78901, actual: 78901 }] } })
    assert.doesNotMatch(JSON.stringify(details), /private-|123456|UPDATE|2026|Bearer|78901/)
    assert.match(JSON.stringify(details), /查客户 〔已隐藏〕 的记录/)
})

test("preview-free analysis logs the same public preflight facts as the dialogue", async () => {
    const task = assistantInput({ instruction: "先核对字段和列表方案", datasourceIds: [sourceId] })
    const events: AgentLogStep[] = []
    const journal = new ExecutionJournal(task, event => { if (event) events.push(event) })
    const { assistant } = scriptedReads(sourceId, [
        toolCall("describe_dataset", { sourceId, tableName: "events" }),
        toolCall("validate_query", { sourceId, sql: "SELECT id FROM events" }),
        { kind: "finish", blocks: [{ kind: "explanation", text: "建议将编号列放在左边。" }] },
    ])
    const [reply] = await assistant.turn(task, { ...turnOptions, journal })
    assert.ok(reply?.kind === "text" && !reply.blocked && reply.systemFacts?.includes("未执行查询"))
    assert.partialDeepStrictEqual(events.at(-1)?.data, { draftGenerated: false, previewAvailable: false,
        result: { systemFacts: reply.systemFacts } })
    assert.doesNotMatch(JSON.stringify(events), /SELECT id FROM events/)
})
