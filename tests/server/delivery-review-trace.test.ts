import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { modelSpan } from "../../server/ai/trace-events.js"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { MAX_TRACE_EVENTS, reviewIssueSchema, traceEventSchema, traceTargetPropertySchema, type AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { deliveryTargetSchema } from "../../server/ai/schemas/delivery-target.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const input = { requestId: randomUUID(), surface: "create" as const,
    aiModel: { provider: "custom" as const, serviceId: randomUUID(), modelId: "private-model", serviceRevision: 1 } }
const prompt = { purpose: "review_delivery", reviewRevision: 2, instruction: "private-instruction",
    expected: [{ field: "private-field" }, { componentId: "private-component" }], facts: [{ value: "private-value" }] }

function finish(trace: TurnTrace) {
    const reports: AssistantTrace[] = []
    trace.finish(report => reports.push(report), "draft")
    assert.equal(reports.length, 1)
    assert.doesNotMatch(JSON.stringify(reports), /private[-_]|SELECT /)
    return reports[0]!
}

test("review usage distinguishes the initial checklist from local retries without charging proposal repairs", async () => {
    const sourceId = randomUUID()
    const request = assistantInput({ instruction: "private-request", datasourceIds: [sourceId] })
    const trace = new TurnTrace(request, randomUUID())
    const componentId = "private_component"
    const field = "private_field"
    const steps = [
        toolCall("describe_dataset", { sourceId, tableName: "private_table", delivery: {
            goal: "create", requirements: [
                { id: "private-t1", requirement: "private-list", proof: "component" },
                { id: "private-t2", requirement: "private-column", proof: "column" },
            ],
        } }),
        toolCall("propose_workspace", { mode: "create", targets: [
            { taskId: "private-t1", kind: "component", componentId }, { taskId: "private-t2", kind: "column", componentId, field },
        ], candidate: { version: 2, title: "private-title",
            queries: [{ id: "q", datasourceId: sourceId, sql: "SELECT private_field FROM private_table" }],
            components: [{ type: "table", queryId: "q", id: componentId, title: "private-list" }] } }),
    ]
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "private-source", engine: "sqlite" }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "private_table", columns: [{ name: field, type: "TEXT" }] }] }),
    }, () => ({
        async request(context, options) {
            options.beforeSend(100)
            options.onDispatch?.(100)
            options.onTokens?.({ inputTokens: 40, outputTokens: 10 })
            if (!options.tools.review_delivery) return steps.shift()
            const { expected } = context as { expected: { taskId: string; possibleRefs: string[] }[] }
            // The first round misattributes the component proof to the column.
            return toolCall("review_delivery", { decision: "deliver", items: expected.map(({ taskId }) => ({
                taskId, status: "completed", refs: expected[0]!.possibleRefs,
            })) })
        },
    }))
    assertDraft(await assistant.turn(request, { ...turnOptions, record: trace.record }))
    const report = finish(trace)
    assert.partialDeepStrictEqual(report, { incomplete: false, calls: 4, inputTokens: 160, outputTokens: 40 })
    assert.equal(report.correctionUsage, undefined)
    const [first, failure, retry, result] = report.events.map(item => item.event)
        .filter(event => (event.kind === "model" || event.kind === "decision") && event.tool === "review_delivery")
    assert.ok(first?.kind === "model" && retry?.kind === "model")
    assert.deepEqual(first.review, { phase: "initial", revision: 1, items: 2 })
    assert.partialDeepStrictEqual(failure, { reason: "validation", itemIndex: 1,
        issue: "review_kind_mismatch", expectedKind: "column", actualKind: "component" })
    assert.deepEqual(retry.review, { phase: "local", revision: 1, items: 1 })
    assert.partialDeepStrictEqual(result, { reason: "review", completed: 2, pending: 0 })
    assert.deepEqual(report.reviewUsage, {
        initial: { calls: 1, items: 2, elapsedMs: first.elapsedMs, inputTokens: 40, outputTokens: 10 },
        local: { calls: 1, items: 1, elapsedMs: retry.elapsedMs, inputTokens: 40, outputTokens: 10 },
    })
})

test("review accounting survives truncated events, failed calls and missing provider usage", () => {
    const trace = new TurnTrace(input, randomUUID())
    for (let i = 0; i < MAX_TRACE_EVENTS / 2; i++) trace.record({ kind: "stage", stage: "model" })
    for (const [bytes, inputTokens] of [[0, 150], [100, 50], [120, undefined]] as const) {
        const span = modelSpan(trace.record, "step", { ...prompt, correction: ["private-reason"] })
        span.sent(bytes)
        span.onTokens({ inputTokens, outputTokens: 4 })
        span.end("error")
    }
    for (let i = 0; i < MAX_TRACE_EVENTS; i++) trace.record({ kind: "stage", stage: "validation" })
    const report = finish(trace)
    assert.ok(report.incomplete)
    assert.ok(!report.events.some(({ event }) => event.kind === "model"))
    assert.partialDeepStrictEqual(report.reviewUsage, { initial: { calls: 0, items: 0 }, local: { calls: 2, items: 4, outputTokens: 8 } })
    assert.equal(report.reviewUsage?.local.inputTokens, undefined)
    assert.equal(report.calls, 2)
})

test("review diagnostics only accept known issue codes, evidence kinds and indexes", () => {
    assert.deepEqual(traceTargetPropertySchema.options, deliveryTargetSchema.keyof().options)
    assert.equal(traceEventSchema.safeParse({ kind: "decision", reason: "correction", targetIndex: 1,
        targetProperty: "private-unknown-field" }).success, false)
    const event = { kind: "decision", tool: "review_delivery", reason: "validation", itemIndex: 0 } as const
    for (const issue of reviewIssueSchema.options) assert.ok(traceEventSchema.safeParse({ ...event, issue }).success)
    for (const extra of [{ issue: "private-message" }, { expectedKind: "private-field" }, { itemIndex: -1 },
        { actualKind: "private-kind" }, { field: "private-field" }, { componentId: "private-component" }]) {
        assert.ok(!traceEventSchema.safeParse({ ...event, ...extra }).success)
    }
    const trace = new TurnTrace(input, randomUUID())
    trace.record({ ...event, issue: "private-message" })
    modelSpan(trace.record, "step", { ...prompt, purpose: "other" }).end("error")
    assert.equal(finish(trace).reviewUsage, undefined)
})
