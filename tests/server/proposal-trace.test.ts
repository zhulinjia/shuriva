import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { jsonSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { toolRecorder } from "../../server/ai/trace-events.js"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { traceEventSchema, type AssistantTrace, type TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, proposalDocument } from "../fixtures/assistant-input.js"

const id = randomUUID()
const input = assistantInput({ instruction: "private-goal", datasourceIds: [id] })

for (const local of [true, false]) test("proposal diagnostics preserve only checked paths and count correction costs: " + local, async () => {
    const run = new TurnTrace(input, randomUUID())
    const controls = [{ field: "reference", operator: "contains" }, { field: "stage", operator: "eq" }]
    const candidate = { version: 3, title: "private-title",
        queries: [{ id: "q", datasourceId: id, sql: "SELECT reference, stage FROM records" }],
        components: [{ type: "table", id: "list", title: "private-list", queryId: "q", controls }] }
    const invalid = controls.map(c => ({ ...c, "private-key": "private-value", "private-other": { field: "private-data" } }))
    const advice = toolCall("list_workspace_capabilities", { contract: "component.table" })
    // Mixed failures still allow help before a local patch. With just one
    // decision left, the model can also resubmit a complete corrected draft.
    const steps = [toolCall("describe_dataset", { sourceId: id, tableName: "records" }),
        ...(!local ? [advice] : []),
        toolCall("propose_workspace", { create: proposalDocument({
            ...candidate, components: [{ ...candidate.components[0], ...(local && { title: "" }), controls: invalid }] }) }),
        ...(local ? [advice] : []),
        local ? toolCall("repair_proposal", { revision: 1, edits: [
            { op: "set", path: ["candidate", "components", 0, "title"], value: "private-list" },
            ...controls.map((_, i) => ({ op: "keep_declared", path: ["candidate", "components", 0, "controls", i] })),
        ] }) :
            toolCall("propose_workspace", { create: proposalDocument(candidate) }),
    ]
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "private-source", engine: "sqlite" }),
        prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "records", columns: [
            { name: "reference", type: "TEXT" }, { name: "stage", type: "TEXT" },
        ] }] }),
    }, () => ({
        async request(context, options) {
            assert.doesNotMatch(JSON.stringify(context), /private-key|private-value|private-data|private-other/)
            options.beforeSend(100)
            options.onDispatch?.(100)
            options.onTokens?.({ inputTokens: 10, outputTokens: 4 })
            assert.ok(steps.length)
            const decision = steps.shift()!
            assert.ok(Object.hasOwn(options.tools, decision.tool))
            return decision
        },
    }), { limits: { ...defaultAssistantLimits, modelRequests: steps.length } })
    const blocks = await assistant.turn(input, { ...turnOptions, record: run.record })
    assertDraft(blocks)
    const reports: AssistantTrace[] = []
    run.finish(report => reports.push(report), "draft")
    const report = reports[0]!
    assert.ok(report && !report.incomplete)
    const rejected = report.events.find(({ event }) => event.kind === "tool" && event.code === "invalid_input")?.event
    assert.ok(rejected?.kind === "tool")
    assert.match(rejected.proposalVersion!, /^[a-f0-9]{16}$/)
    assert.equal(rejected.parameterIssues?.length, local ? 3 : 2)
    const extraKeys = rejected.parameterIssues!.filter(issue => issue.rule === "unrecognized_keys")
    assert.equal(extraKeys.length, 2)
    for (const [i, issue] of extraKeys.entries()) {
        assert.partialDeepStrictEqual(issue, { path: ["components", 0, "controls", i],
            rule: "unrecognized_keys", component: "table", unknownCount: 2, detailRead: !local })
        assert.equal(issue.inline, true)
    }
    const count = local ? 2 : 1
    assert.deepEqual(report.correctionUsage, { local: Number(local), resubmit: Number(!local), calls: count,
        inputTokens: 10 * count, outputTokens: 4 * count })
    assert.doesNotMatch(JSON.stringify(report), /private-|SELECT |records|reference/)
})

test("diagnostic projection drops unknown components, dynamic record keys and unsupported properties", () => {
    const events: TraceEvent[] = []
    const write = toolRecorder(event => events.push(event), () => ({ inputSchema: jsonSchema({ type: "object" }) }))
    write({ tool: "propose_workspace", code: "invalid_input", elapsedMs: 1 }, {
        candidate: { components: [{ type: "private-component" }] },
    }, { ok: false, code: "invalid_input", message: "private-message", validation: [
        { path: ["candidate", "components", 0, "private-key"], code: "invalid_type", reason: "private-reason", stage: "contract" },
        { path: ["candidate", "queries", 0, "parameters", "private-parameter"], code: "invalid_value", reason: "", stage: "contract" },
    ] })
    const event = events[0]
    assert.ok(event?.kind === "tool")
    assert.deepEqual(event.parameterIssues?.map(issue => issue.path.at(-1)), ["*", "*"])
    assert.doesNotMatch(JSON.stringify(traceEventSchema.parse(event)), /private-/)
    assert.ok(!traceEventSchema.safeParse({ ...event, parameterIssues: [{ ...event.parameterIssues![0], keys: ["raw"] }] }).success)
})

test("edit diagnostics use the selected component type without logging a component ID", () => {
    const events: TraceEvent[] = []
    const write = toolRecorder(event => events.push(event), undefined, id => id === "private-target" ? "table" : undefined)
    write({ tool: "propose_workspace", code: "invalid_input", elapsedMs: 1 }, {
        candidate: { operations: [{ type: "component.update", componentId: "private-target" },
            { type: "query.replace", componentId: "private-target", component: { type: "table" } }] },
    }, { ok: false, code: "invalid_input", message: "private-message", validation: [
        { path: ["candidate", "operations", 0, "changes", "controls", 1], code: "unrecognized_keys", reason: "", stage: "contract", unknownCount: 3 },
        { path: ["candidate", "operations", 1], code: "unrecognized_keys", reason: "", stage: "contract", unknownCount: 2 },
    ] })
    const event = events[0]
    assert.ok(event?.kind === "tool")
    assert.partialDeepStrictEqual(event.parameterIssues?.[0], { component: "table", unknownCount: 3 })
    assert.equal(event.parameterIssues?.[1]?.component, undefined)
    assert.doesNotMatch(JSON.stringify(event), /private-/)
})

test("correction statistics never estimate missing tokens or count undispatched calls", () => {
    const trace = new TurnTrace(input, randomUUID())
    for (const [bytes, inputTokens] of [[0, 900], [10, 1], [10, undefined]] as const) trace.record({
        kind: "model", purpose: "step", action: "call", tool: "repair_proposal", bytes,
        correction: "local", observations: 0, elapsedMs: 2, inputTokens, outputTokens: 8,
    })
    const reports: AssistantTrace[] = []
    trace.finish(value => reports.push(value), "draft")
    const totals = reports[0]!.correctionUsage
    assert.equal(totals?.calls, 2)
    assert.equal(totals?.local, 2)
    assert.equal(totals?.inputTokens, undefined)
    assert.equal(totals?.outputTokens, 16)
})
