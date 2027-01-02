import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { modelSpan } from "../../server/ai/trace-events.js"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { traceEventSchema, type AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { readStoredEntry, readStoredTrace, storedAgentEntrySchema } from "../../server/operations/schemas/agent-log.js"

const input = { requestId: randomUUID(), surface: "create" as const,
    aiModel: { provider: "custom" as const, serviceId: randomUUID(), modelId: "private-model", serviceRevision: 1 } }
const prompt = { instruction: "private-instruction" }

function finish(trace: TurnTrace) {
    const reports: AssistantTrace[] = []
    trace.finish(report => reports.push(report), "draft")
    assert.equal(reports.length, 1)
    assert.doesNotMatch(JSON.stringify(reports), /private[-_]|SELECT /)
    return reports[0]!
}

test("a tightened request records only the dispatched repair choices and byte counts", () => {
    const trace = new TurnTrace(input, randomUUID())
    const view = { revision: 3, validation: [{ tool: "propose_workspace", reason: "private-error" }],
        bindingOptions: ["private-binding"], editable: [["private-location"]], workingMemory: ["private-note"],
        results: [{ data: "private-data" }] }
    const span = modelSpan(trace.record, "step", view)
    span.context({ ...view, suggestedRepair: { option: 0 } }, undefined, true)
    span.context(view, undefined, true)
    span.sent(400)
    span.end("call", "repair_proposal")
    const event = finish(trace).events[0]!.event
    assert.ok(event.kind === "model" && event.memoryBytes && event.recoveryBytes && event.evidenceBytes)
    assert.deepEqual(event.repairView, { revision: 3, editable: 1, offered: true, choices: 1, suggestion: false })
    assert.equal(traceEventSchema.safeParse({ ...event, repairView: { ...event.repairView, input: "private" } }).success, false)
})

test("trace retains middle events, failed calls and missing provider usage", () => {
    const trace = new TurnTrace(input, randomUUID())
    for (let i = 0; i < 60; i++) trace.record({ kind: "stage", stage: "model" })
    for (const [bytes, inputTokens] of [[0, 150], [100, 50], [120, undefined]] as const) {
        const span = modelSpan(trace.record, "step", { ...prompt, correction: ["private-reason"] })
        span.sent(bytes)
        span.onTokens({ inputTokens, outputTokens: 4 })
        span.end("error")
    }
    for (let i = 0; i < 120; i++) trace.record({ kind: "stage", stage: "validation" })
    const report = finish(trace)
    assert.ok(!report.incomplete)
    assert.equal(report.events.filter(({ event }) => event.kind === "model").length, 3)
    assert.equal(report.calls, 2)
})

test("new traces reject retired review event types and unregistered diagnostic fields", () => {
    for (const event of [
        { kind: "decision", tool: "review_delivery", reason: "validation" },
        { kind: "decision", reason: "correction", targetProperty: "private-field" },
        { kind: "decision", reason: "validation", assessment: "missing", reviewMode: "local" },
    ]) assert.equal(traceEventSchema.safeParse(event).success, false)
})

test("old audit entries are readable only through history, without reviving the retired tool", () => {
    const traceId = randomUUID()
    const previous = { purpose: "agent-execution-entry", traceId,
        entry: { seq: 7, at: 34, event: { kind: "detail", category: "acceptance", modelCall: 2,
            data: { checks: [{ status: "unverified" }] } } } }
    const saved = readStoredEntry(previous)
    assert.deepEqual(saved.entry.event, { kind: "detail", category: "archive", data: previous.entry.event })
    assert.equal(storedAgentEntrySchema.safeParse(saved).success, false)
    assert.equal(storedAgentEntrySchema.safeParse(previous).success, false)
    assert.throws(() => readStoredEntry({ ...previous, purpose: "dialogue" }))
    assert.throws(() => readStoredEntry({ ...previous, traceId: "invalid" }))

    const current = finish(new TurnTrace(input, traceId))
    const old = { ...current, events: [
        { at: 4, event: { kind: "model", purpose: "step", action: "call", tool: "describe_dataset", elapsedMs: 4,
            bytes: 80, observations: 0, wire: { protocol: "native", tools: ["describe_dataset"], deliveryBytes: 20 } } },
        { at: 20, event: { kind: "decision", reason: "review", tool: "review_delivery", completed: 1 } },
    ] }
    const archived = readStoredTrace(old)
    assert.equal(archived.incomplete, true)
    assert.equal(archived.events.length, 1)
    assert.doesNotMatch(JSON.stringify(archived), /review_delivery|deliveryBytes/)
    assert.throws(() => readStoredTrace({ ...current, unexpected: "private" }))
})
