import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { timedRead } from "../../server/ai/trace-events.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"

const input = { requestId: randomUUID(), surface: "create" as const,
    aiModel: { provider: "custom" as const, serviceId: randomUUID(), modelId: "private-id", serviceRevision: 1 } }

test("timings preserve read failures and carry no query, source or diagnostics", async () => {
    const run = new TurnTrace(input, randomUUID())
    const error = new Error("private-diagnostics")
    await assert.rejects(timedRead(run.record, "preflight", async () => { throw error }), e => e === error)
    const value = await timedRead(run.record, "recheck", async () => "private-query")
    assert.equal(value, "private-query")
    assert.equal(await timedRead(() => { throw error }, "sources", async () => 42), 42)
    let trace: AssistantTrace | undefined
    run.finish(t => { trace = t }, "failed")
    assert.ok(trace)
    assert.equal(trace.calls, 0)
    assert.deepEqual(trace.events.map(({ event }) => event.kind === "timing" && [event.phase, event.ok]),
        [["preflight", false], ["recheck", true]])
    assert.doesNotMatch(JSON.stringify(trace), /private-/)
})

test("trace projects only bounded metadata and finalizes once per attempt", () => {
    const reports: AssistantTrace[] = []
    const id = randomUUID()
    const run = new TurnTrace(input, id)
    const extra = { kind: "stage" as const, stage: "tool" as const, prompt: "private-input" }
    run.record(extra)
    run.record({ kind: "model", purpose: "step", action: "question", bytes: 120, observations: 0,
        elapsedMs: 2, inputTokens: 15, outputTokens: 8 })
    run.record({ kind: "decision", reason: "model_question" })
    run.finish(report => reports.push(report), "question", { repair: "none" })
    run.finish(report => reports.push(report), "failed")
    assert.equal(reports.length, 1)
    assert.ok(reports[0])
    assert.equal(reports[0].conversationId, id)
    assert.equal(reports[0].events.length, 2)
    assert.equal(reports[0].incomplete, true)
    assert.equal(reports[0].inputTokens, 15)
    assert.doesNotMatch(JSON.stringify(reports), /private-/)
})

test("an attempt blocked before dispatch does not count as traffic", () => {
    const run = new TurnTrace(input, randomUUID())
    run.record({ kind: "model", purpose: "step", action: "error", bytes: 0, observations: 0, elapsedMs: 1 })
    let trace: AssistantTrace | undefined
    run.finish(value => { trace = value }, "failed", { repair: "none" }, "budget")
    assert.equal(trace?.calls, 0)
    assert.equal(trace.bytes, 0)
    assert.equal(trace.events.length, 1)
})

test("cache and reasoning details partition the reported totals and a partial detail stays unknown", () => {
    const trace = new TurnTrace(input, randomUUID())
    for (const reasoningTokens of [1, undefined]) trace.record({
        kind: "model", purpose: "step", action: "call", tool: "repair_proposal", bytes: 1024, toolBytes: 510,
        contextBytes: 108, systemBytes: 95, observations: 1, elapsedMs: 1, inputTokens: 25, outputTokens: 7,
        cacheReadTokens: 20, noCacheTokens: 5, reasoningTokens,
    })
    let report: AssistantTrace | undefined
    trace.finish(value => { report = value }, "draft")
    assert.partialDeepStrictEqual(report, { calls: 2, inputTokens: 50, outputTokens: 14, cacheReadTokens: 40, noCacheTokens: 10 })
    assert.equal(report?.reasoningTokens, undefined)
    assert.partialDeepStrictEqual(report?.events[0]?.event, { tool: "repair_proposal", toolBytes: 510, reasoningTokens: 1 })
})

test("all events and totals survive a long session", () => {
    const trace = new TurnTrace(input, randomUUID())
    for (let i = 0; i < 150; i++) trace.record({ kind: "stage", stage: "model" })
    trace.record({ kind: "model", purpose: "step", action: "call", bytes: 123, observations: 0,
        elapsedMs: 1, inputTokens: 19, outputTokens: 6 })
    trace.record({ kind: "tool", tool: "describe_dataset", code: "ok", elapsedMs: 1 })
    let report: AssistantTrace | undefined
    trace.finish(value => { report = value }, "question")
    assert.equal(report?.events.length, 153)
    assert.deepEqual(report?.events.at(-1)?.event, { kind: "decision", reason: "other_question" })
    assert.partialDeepStrictEqual(report, { calls: 1, tools: 1, bytes: 123, inputTokens: 19, outputTokens: 6, incomplete: false })
})

test("a long turn always retains the final reason, even with detailed usage for every request", () => {
    const run = new TurnTrace(input, randomUUID())
    for (let i = 0; i < 150; i++) {
        run.record({ kind: "model", purpose: "step", action: "metadata", tool: "list_workspace_capabilities",
            observations: 42, inputTokens: 123456, outputTokens: 654321, cacheReadTokens: 123456, cacheWriteTokens: 123456,
            noCacheTokens: 123456, reasoningTokens: 123456, toolBytes: 123456, systemBytes: 123456, contextBytes: 123456,
            bytes: 123456, elapsedMs: 4000 })
    }
    run.record({ kind: "decision", reason: "validation", tool: "validate_query", stage: "prepare", issue: "sql_invalid" })
    let report: AssistantTrace | undefined
    run.finish(value => { report = value }, "blocked")
    assert.ok(report && !report.incomplete)
    assert.equal(report.calls, 150)
    assert.equal(report.events.length, 151)
    assert.ok(Buffer.byteLength(JSON.stringify(report)) > 32_768)
    assert.partialDeepStrictEqual(report.events.at(-1)?.event, { reason: "validation", stage: "prepare", issue: "sql_invalid" })
})

test("trace preserves missing usage and isolates sink failures", () => {
    const run = new TurnTrace(input, randomUUID())
    for (let i = 0; i < 103; i++) run.record({ kind: "stage", stage: "model" })
    let report: AssistantTrace | undefined
    run.finish(value => { report = value; throw Error("storage unavailable") }, "cancelled")
    assert.ok(report)
    assert.equal(report.events.length, 103)
    assert.equal(report.incomplete, false)
    assert.equal(report.outputTokens, undefined)
})
