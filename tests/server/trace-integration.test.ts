import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "../../server/ai/failure.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { traceFailure, toolRecorder } from "../../server/ai/trace-events.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

test("a throwing tool remains visible without retaining its error or arguments", () => {
    const events: AssistantTrace["events"][number]["event"][] = []
    const failure = new Error("private-exception")
    const tools = new WorkspaceTools({
        signal: new AbortController().signal, sources: [{ id: randomUUID(), tables: [] }],
        getDataset() { throw failure },
        trace: toolRecorder(event => events.push(event)),
    })
    assert.throws(() => tools.run("describe_dataset", { sourceId: randomUUID(), tableName: "private-name" }), error => error === failure)
    assert.equal(events.length, 1)
    assert.ok(events[0]?.kind === "tool" && events[0].tool === "describe_dataset" && events[0].code === "unavailable")
    assert.doesNotMatch(JSON.stringify(events), /private-/)
})

test("local validation failures are not attributed to the provider", () => {
    for (const code of ["ai_invalid_table_columns", "ai_query_fields_unavailable", "ai_invalid_query_plan", "ai_invalid_workspace"] as const) {
        assert.equal(traceFailure(aiFailure(code)), "validation")
    }
    assert.equal(traceFailure(aiFailure("ai_context_too_large")), "budget")
    assert.equal(traceFailure(aiFailure("ai_provider_unavailable")), "provider")
})

test("model, metadata, context, outcome and usage correlate without retaining raw payloads", async t => {
    const id = randomUUID()
    const input = { ...assistantInput({ datasourceIds: [id], instruction: "secret-goal" }), conversationId: randomUUID() }
    const reports: AssistantTrace[] = []
    const diagnostics = new TurnDiagnostics(undefined, report => reports.push(report))
    t.after(() => diagnostics.dispose())
    const traceId = randomUUID()
    const trace = diagnostics.track(input, traceId)
    let count = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, engine: "sqlite", name: "secret-source" }),
        describe: async () => ({ tables: [{ name: "secret-table", columns: [{ name: "secret-field", type: "TEXT" }] }],
            preferences: { ...emptyDatasourcePreferences(), access: { version: 3, tables: [{ name: "secret-table", columns: [readableField("secret-field")] }] } }, warnings: [] }),
        isScopeCurrent: () => true,
    }, () => ({
        async request(prompt, options) {
            assert.ok(!JSON.stringify(prompt).includes(input.conversationId))
            options.beforeSend(100)
            options.onDispatch?.(100)
            options.onTokens?.({ inputTokens: 9, outputTokens: 4 })
            count++
            if (count === 1) return toolCall("list_datasets", { search: "secret-miss" })
            if (count === 2) return toolCall("describe_dataset", { sourceId: id, tableName: "secret-table" })
            return { kind: "finish", blocks: [{ kind: "question", text: "secret-answer" }] }
        },
    }))
    const blocks = await assistant.turn(input, { ...turnOptions, record: trace.record, onUsage: trace.usage })
    trace.complete({ requestId: input.requestId, traceId, blocks })
    const report = reports[0]
    assert.ok(report && !report.incomplete)
    assert.equal(report.outcome, "question")
    assert.equal(report.inputTokens, 27)
    assert.equal(report.calls, 3)
    assert.equal(report.tools, 2)
    assert.equal(report.conversationId, input.conversationId)
    assert.ok(report.events.some(({ event: e }) => e.kind === "tool" && e.matches === 0 && e.suggestions === 1))
    assert.ok(report.events.some(({ event: e }) => e.kind === "tool" && e.columns === 1 && e.dataset === 1 && !("rules" in e)))
    assert.ok(report.events.some(({ event: e }) => e.kind === "decision" && e.reason === "model_question"))
    assert.doesNotMatch(JSON.stringify(reports), /secret-/)
    const retry = diagnostics.track(input, randomUUID())
    retry.fail("failed", new Error("secret-message"))
    assert.equal(reports[1]?.failure, "internal")
    assert.doesNotMatch(JSON.stringify(reports), /secret-/)
})
