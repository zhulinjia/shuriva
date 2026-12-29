import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { draftDiagnostics } from "../../server/ai/draft-validation.js"
import { draftFeedback, draftIssue, parseToolInput } from "../../server/ai/validation-feedback.js"
import { rejectedModes } from "../../server/ai/turn-recovery.js"
import { z } from "zod"
import { toolResultDetail, turnActivity } from "../../server/ai/activity.js"
import { toolRecorder } from "../../server/ai/trace-events.js"
import { traceEventSchema, traceIssueSchema, workspaceBindingIssueSchema, type TraceEvent } from "../../shared/schemas/assistant-trace.js"
import { assistantDiagnosticsSchema } from "../../shared/schemas/assistant-diagnostics.js"
import { seedModelService } from "../fixtures/model-service.js"
import { assistantInput, toolCall } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

test("C41 bounded receipt counters survive timeline truncation and omit unregistered names", () => {
    const log = turnActivity()
    log.receipts.submit("private-tool")
    log.receipts.submit("propose_workspace")
    log.write({ kind: "model", action: "call", tool: "propose_workspace", purpose: "step", elapsedMs: 1, bytes: 12, observations: 0 })
    for (let i = 0; i < 100; i++) log.write({ kind: "tool", tool: "propose_workspace", code: "invalid_draft", elapsedMs: 1 })
    assert.ok(log.items.some(step => step.code === "omitted"))
    assert.deepEqual(log.receipts.submissions, [{ tool: "propose_workspace", submitted: 1, executed: 100,
        failed: 100, passed: 0, cached: 0, cachedFailures: 0 }])
})

test("C22 edit diagnostics distinguish unchanged settings and structural constraints without persisting input", () => {
    const steps = [
        draftIssue("invalid_document", ["editPlan"], "未改变预期目标。", "edit_constraint"),
        draftIssue("invalid_document", ["editPlan", "unchanged"], "没有变化。", "unchanged"),
        draftIssue("invalid_document", ["operations", 0, "changes", "columns", 1, "width"], "需要有效宽度。"),
    ]
    const privatePath = ["operations", 1, "query", "parameters", "editPlan", "operations", "changes"]
    const diagnostics = draftDiagnostics([...steps, { code: "invalid_document", path: privatePath, message: "private-value" }])
    assert.deepEqual(draftFeedback(steps).slice(0, 2).map(f => f.code), ["edit_constraint", "unchanged"])
    assert.deepEqual(diagnostics.map(d => d.path), [...steps.map(s => s.path), ["operations", 1, "query", "parameters", "*", "*", "*"]])
    for (const item of diagnostics) traceEventSchema.parse({ kind: "rejection", issues: 1, ...item })
    for (const code of workspaceBindingIssueSchema.options) assert.ok(traceIssueSchema.safeParse(code).success)
    assert.doesNotMatch(JSON.stringify(diagnostics), /private|没有变化|未改变/)
})

test("C22 contract feedback keeps only declared public keys and modes when a rejected goal rolls back", () => {
    const invalid = parseToolInput(z.strictObject({ "private-field": z.string().optional() }), { "private-key": "secret" })
    assert.ok(!invalid.success)
    assert.doesNotMatch(JSON.stringify(invalid.validation), /private|secret/)
    assert.equal(invalid.validation[0]?.unknownCount, 1)
    const modes = rejectedModes({ code: "invalid_value", tool: "propose_workspace", path: ["mode"], reason: "private",
        constraint: { choices: ["private-key", "operations", "replace"] } })
    assert.deepEqual(modes, { section: "mode", goal: "edit", allowedModes: ["operations", "replace"] })
})

test("activity, diagnostics and traces agree on projection failures without raw values or unregistered issues", t => {
    const runs = new TurnDiagnostics()
    t.after(() => runs.dispose())
    const request = randomUUID()
    const run = runs.start("test", request, randomUUID())
    const trace: TraceEvent[] = []
    const activity = turnActivity(e => trace.push(e))
    const write = toolRecorder(activity.write)
    const tool = "inspect_field"
    for (const inspection of ["too_many_values", "empty", "no_new_mappings", "dictionary_conflict", "timeout", "scope_changed", "access_denied", "unsupported", "unavailable", "success"]) {
        const fallback = inspection === "timeout" && { reusedDictionary: true }
        const result = { ok: true as const, data: { status: inspection, targetRef: "private-field", reason: "private-reason", ...fallback } }
        const event = { tool, code: "ok" as const, elapsedMs: 2, ...toolResultDetail(tool, result) }
        run.tool(event)
        write(event, { input: "private-input" }, result)
        const expected = { inspection, ...(inspection === "too_many_values" && { valueLimit: 20 }), ...fallback }
        assert.partialDeepStrictEqual(activity.items.at(-1), expected)
        assert.partialDeepStrictEqual(trace.at(-1), expected)
        assert.partialDeepStrictEqual(runs.read("test", request)?.tools.at(-1), expected)
    }
    for (const code of ["inspection_classification", "private-dynamic-key"]) {
        const result = { ok: false as const, code: "invalid_input" as const, message: "private-reason",
            validation: [{ code, path: ["private-input"], reason: "private-reason" }] }
        const event = { tool, code: result.code, elapsedMs: 1, ...toolResultDetail(tool, result) }
        run.tool(event)
        write(event, {}, result)
        const known = code === "inspection_classification"
        assert.equal(traceIssueSchema.safeParse(code).success, known)
        assert.equal(activity.items.at(-1)?.issue, known ? code : undefined)
        assert.equal(runs.read("test", request)?.tools.at(-1)?.issue, known ? code : undefined)
    }
    assert.doesNotMatch(JSON.stringify([activity.items, trace, runs.read("test", request)]), /private-/)
})

test("diagnostics only retain bounded event metadata, isolate attempts and expire without a second request", t => {
    let now = 1
    const runs = new TurnDiagnostics(() => now)
    t.after(() => runs.dispose())
    const requestId = randomUUID()
    const trace = randomUUID()
    const first = runs.start("A", requestId, trace)
    now += 30
    first.stage("model")
    first.tool({ tool: "private SQL or script", code: "ok", elapsedMs: 3 })
    const event = { tool: "describe_dataset", code: "ok", elapsedMs: 20, response: "private-data" } as const
    first.tool(event)
    now += 100
    first.finish("cancelled")
    first.stage("delivery")
    first.tool(event)
    now += 100
    const report = assistantDiagnosticsSchema.parse(runs.read("A", requestId, trace))
    assert.equal(report.state, "cancelled")
    assert.equal(report.elapsedMs, 130)
    assert.deepEqual(report.stages, [{ stage: "input", elapsedMs: 30 }, { stage: "model", elapsedMs: 100 }])
    assert.deepEqual(report.tools, [{ tool: "describe_dataset", code: "ok", elapsedMs: 20 }])
    const other = randomUUID()
    runs.start("B", requestId, other)
    runs.start("A", requestId, randomUUID())
    assert.equal(runs.read("A", requestId)?.state, "running")
    assert.equal(runs.read("A", requestId, trace)?.state, "cancelled")
    assert.equal(runs.read("A", requestId, other), undefined)
    assert.equal(runs.read("B", requestId, trace), undefined)
    assert.equal(runs.read("A", randomUUID(), trace), undefined)
    runs.clearSession("A")
    assert.equal(runs.read("A", requestId), undefined)
    assert.equal(runs.read("B", requestId)?.traceId, other)
    now += 600_000
    assert.equal(runs.read("B", requestId), undefined)
    runs.start("A", requestId, trace)
    for (let i = 0; i < 128; ++i) runs.start("B", randomUUID(), randomUUID())
    assert.equal(runs.read("A", requestId), undefined)
})

test("live diagnostics expose actual stages and tool outcomes only to the originating session", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "private-source", createSqliteFile("sample", ["private-value"]))
    const input = assistantInput({ instruction: "private-instruction", datasourceIds: [id] })
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "private-key", model: input.aiModel.modelId })
    const url = "/api/assistant/turns"
    const read = (owner: string, trace?: string) => app.inject({
        method: "GET", headers: { cookie: owner },
        url: url + "/" + input.requestId + "/diagnostics" + (trace ? "?traceId=" + trace : ""),
    })
    const headers = { ...WRITE_HEADERS, cookie }
    let calls = 0
    let active: unknown
    t.mock.method(globalThis, "fetch", async () => {
        if (!calls++) {
            active = (await read(cookie)).json()
            return Response.json(chatToolReply(toolCall("list_datasets", { delivery: { goal: "answer", requirements: [{ requirement: "查看数据目录" }] } }), "assistant_step"))
        }
        return Response.json(chatToolReply({ kind: "finish", blocks: [{ kind: "evidence", ref: "r1" }] }, "assistant_step"))
    })
    const reply = await app.inject({ method: "POST", url, headers, payload: input })
    assert.equal(reply.statusCode, 200, reply.body)
    const running = assistantDiagnosticsSchema.parse(active)
    assert.equal(running.state, "running")
    assert.equal(running.stages.at(-1)?.stage, "model")
    const { traceId } = reply.json()
    assert.equal(running.traceId, traceId)
    const history = await app.inject({ method: "GET", url: "/api/assistant/traces/" + traceId, headers })
    assert.equal(history.statusCode, 200)
    assert.equal(history.json().calls, calls)
    assert.ok(history.json().bytes > 0)
    assert.doesNotMatch(history.body, /private-|sample|example\.test|assistant_step/)
    const final = await read(cookie, traceId)
    assert.equal(final.statusCode, 200)
    assert.match(final.headers["cache-control"] ?? "", /no-store/)
    assert.doesNotMatch(final.body, /private-|sample|example\.test|assistant_step/)
    const success = assistantDiagnosticsSchema.parse(final.json())
    assert.equal(success.state, "answer")
    assert.equal(success.tools[0]?.tool, "list_datasets")
    assert.equal(success.tools[0]?.code, "ok")
    assert.equal(success.stages.reduce((sum, stage) => sum + stage.elapsedMs, 0), success.elapsedMs)
    const failed = await app.inject({ method: "POST", url, headers,
        payload: { ...input, aiModel: { ...input.aiModel, serviceRevision: 2 } } })
    assert.ok(failed.statusCode >= 400)
    const failure = assistantDiagnosticsSchema.parse((await read(cookie, failed.json().traceId)).json())
    assert.equal(failure.state, "failed")
    assert.equal(failure.traceId, failed.json().traceId)
    assert.deepEqual((await read(cookie, traceId)).json(), success)
    assert.equal((await read(await login(), traceId)).statusCode, 404)
    assert.equal((await read(cookie, randomUUID())).statusCode, 404)
    assert.equal(calls, 2)
    await app.inject({ method: "POST", headers, url: "/api/auth/logout" })
    assert.equal((await read(cookie, traceId)).statusCode, 401)
})
