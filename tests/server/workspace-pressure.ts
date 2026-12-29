// Run separately with node --expose-gc --import tsx tests/server/workspace-pressure.ts.
// --baseline records historical missing drafts/tools. Scope, content and byte checks still apply.
import assert from "node:assert/strict"
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { assistantTurnSchema } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_QUERY_FIELD_LIMIT } from "../../shared/schemas/table-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"

type Load = { components: number; queries: number; fields: number; sources: number; description: number; sessions: number }
// Optional second matrix. Keep the baseline workload unchanged for timing comparisons.
const replan = process.argv.includes("--replan")
const simple: Load = { components: 1, queries: 1, fields: 10, sources: 1, description: 0, sessions: 1 }
const matrix: Load[] = [
    simple,
    ...[5, 10, 15, 20, 30, 40].map(components => ({ ...simple, components, fields: 100 })),
    ...[5, 10, 20].map(queries => ({ ...simple, components: 20, queries })),
    ...[40, 100, 200, 500].map(fields => ({ ...simple, fields, queries: 5, components: 5 })),
    ...[2, 5, 10].map(sources => ({ ...simple, sources, queries: 10, components: 10 })),
    ...[8, 350].map(description => ({ ...simple, description })),
    ...[5, 10].map(sessions => ({ ...simple, sessions })),
    { components: 40, queries: 20, fields: 500, sources: 10, description: 350, sessions: 1 },
]

function scenario(load: Load, tickets: TransformTickets) {
    const datasourceIds: string[] = Array.from({ length: load.sources }, () => randomUUID())
    const fields = Array.from({ length: load.fields }, (_, i) => "column_" + i)
    const comment = "说".repeat(load.description)
    const schema = fixtureSchema({ warnings: [], tables: [{
        name: "items", columns: fields.map(name => ({ name, type: "TEXT", comment })),
    }] })
    for (const column of schema.preferences.access.tables[0]!.columns) column.allowAiValues = true
    // Wide source schemas are projected through legal queries, each with at most 100 output columns.
    const queries = Array.from({ length: load.queries }, (_, i) => {
        const start = (i * WORKSPACE_QUERY_FIELD_LIMIT) % fields.length
        const selected = fields.slice(start, start + WORKSPACE_QUERY_FIELD_LIMIT)
        return nativeQuery(datasourceIds[i % datasourceIds.length]!, "SELECT " + selected.join(", ") + " FROM items",
            "items", selected, { id: "q" + i })
    })
    assert.equal(new Set(queries.flatMap(q => q.fields)).size, load.fields)
    const components = Array.from({ length: load.components }, (_, i) => ({
        id: "list" + i, type: "table", title: "清单" + i, queryId: queries[i % queries.length]!.id,
    }))
    const current = workspaceDocumentSchema.parse({ version: 2, title: "工作台", queries, components })
    const assistant = new WorkspaceAssistant({
        getPublic: id => datasourceIds.includes(id) ? { id, name: "目录" + datasourceIds.indexOf(id), engine: "sqlite" } : null,
        isScopeCurrent: id => datasourceIds.includes(id),
        async describe(id) {
            const run = active.getStore()!
            run.metadata++
            assert.ok(datasourceIds.includes(id))
            return schema
        },
        prepareRead: fixturePrepareRead,
        async execute() {
            active.getStore()!.reads++
            throw new Error("Unexpected row read")
        },
    }, () => new ConfiguredWorkspaceModel({
        provider: "deepseek", model: "deepseek-flash", baseUrl: "https://mock.invalid", apiKey: "fixture",
    }), { transformTickets: tickets })
    return { current, assistant, datasourceIds, target: components.at(-1)!, comment }
}

function session({ current, target, datasourceIds, comment }: ReturnType<typeof scenario>, marker: string) {
    const instruction = (comment ? "请先核对字段说明，" : "") + "将" + target.title + "改名为" + marker
    const input = assistantTurnSchema.parse({ ...assistantInput({ current, instruction, datasourceIds }), conversationId: randomUUID() })
    return {
        input, marker, targetId: target.id, comment,
        bytes: 0, context: 0, maxRequest: 0, tools: 0, requests: 0, calls: 0, reads: 0, metadata: 0,
        explanations: 0, available: false, failure: undefined as unknown,
    }
}
type Run = ReturnType<typeof session>
const active = new AsyncLocalStorage<Run>()

// Intercept the serialized native request without retaining the payload in a mock's call history.
async function intercept(url: Parameters<typeof fetch>[0], init?: RequestInit) {
    const run = active.getStore()!
    try {
        assert.equal(new URL(String(url)).origin, "https://mock.invalid")
        await setImmediate()
        const wire = String(init?.body)
        const body = JSON.parse(wire)
        const content = body.messages[1].content as string
        const prompt = JSON.parse(content)
        const names: string[] = body.tools.map((item: { function: { name: string } }) => item.function.name)
        run.requests++
        run.bytes += Buffer.byteLength(wire)
        run.maxRequest = Math.max(run.maxRequest, Buffer.byteLength(wire))
        run.context = Math.max(run.context, Buffer.byteLength(content))
        run.tools += Buffer.byteLength(JSON.stringify(body.tools))
        assert.ok(run.context <= defaultAssistantLimits.promptKiB * 1024)
        assert.ok(run.bytes <= defaultAssistantLimits.requestKiB * 1024)
        for (const token of wire.match(/session_\d+_end/g) ?? []) assert.equal(token, run.marker)
        if (prompt.purpose === "explain_failure") {
            assert.equal(++run.explanations, 1)
            return Response.json(chatToolReply({ blocks: [{ kind: "explanation", text: "本次未交付。" }] }, "finish_turn"))
        }
        assert.equal(prompt.instruction, run.input.instruction)
        if (run.requests === 1) run.available = names.includes("plan_transform") && names.includes("inspect_field")
        const delivery = { goal: "edit", requirements: [{ id: "t1", requirement: run.input.instruction }] }
        if (run.comment && run.requests === 1) {
            assert.ok(names.includes("describe_dataset"))
            return Response.json(chatToolReply({ delivery, sourceId: run.input.datasourceIds[0], tableName: "items" }, "describe_dataset"))
        }
        const step = run.requests - Number(!!run.comment)
        if (run.comment && step === 1) assert.ok(JSON.stringify(prompt.results).includes(run.comment))
        if (replan) {
            if (step === 1) return Response.json(chatToolReply({ ...(!run.comment && { delivery }),
                actions: [{ kind: "add", outputs: ["count"] }] }, "plan_workspace"))
            assert.ok(names.includes("propose_workspace") && step === 2)
            return Response.json(chatToolReply({ mode: "operations", candidate: { operations: [
                { type: "component.rename", componentId: run.targetId, title: run.marker },
            ] } }, "propose_workspace"))
        }
        assert.ok(names.includes("plan_workspace") && content.includes(JSON.stringify(run.targetId)))
        return Response.json(chatToolReply({
            ...(!run.comment && { delivery }), actions: [{ kind: "rename", targetId: run.targetId, title: run.marker }],
        }, "plan_workspace"))
    } catch (error) {
        run.failure ??= error
        throw error
    }
}

async function batch(load: Load, tickets: TransformTickets) {
    const source = scenario(load, tickets)
    const runs = Array.from({ length: load.sessions }, (_, i) => session(source, "session_" + i + "_end"))
    return Promise.all(runs.map(run => active.run(run, async () => {
        const start = performance.now()
        const blocks = await source.assistant.turn(run.input, {
            ...turnOptions, session: run.marker, transformProtocol: true, onProposal: () => assert.fail("Unexpected script"),
            record: e => { if (e.kind === "tool" && !e.system) run.calls++ },
        })
        const ms = performance.now() - start
        if (run.failure) throw run.failure
        assert.equal(run.reads, 0)
        const draft = blocks.some(b => b.kind === "draft")
        if (draft) {
            assert.deepEqual(assertDraft(blocks), { ...source.current, components: source.current.components.map(c =>
                c.id === run.targetId ? { ...c, title: run.marker } : c) })
            assert.equal(run.requests, (replan ? 2 : 1) + Number(!!run.comment))
        }
        const { bytes, context, maxRequest, tools, requests, calls, metadata, available, explanations } = run
        return { ms, draft, bytes, context, maxRequest, tools, requests, calls, metadata, available, explanations }
    })))
}

test("workspace pressure with local native responses", async t => {
    enableTransformProposals(t)
    const original = globalThis.fetch
    const tickets = new TransformTickets()
    t.after(() => {
        globalThis.fetch = original
        tickets.dispose()
        active.disable()
    })
    globalThis.fetch = intercept
    await batch(simple, tickets)
    global.gc?.()
    const before = process.memoryUsage().heapUsed
    const samples = []
    for (const load of matrix) {
        const rows = await batch(load, tickets)
        samples.push(...rows)
        t.diagnostic(JSON.stringify({ load, ...rows[0], success: rows.filter(r => r.draft && r.available).length }))
    }
    const times = samples.map(r => r.ms).sort((a, b) => a - b)
    const percentile = (q: number) => times[Math.ceil(times.length * q) - 1]
    const success = samples.filter(r => r.draft && r.available).length
    await setImmediate()
    global.gc?.()
    t.diagnostic(JSON.stringify({
        replan, scenarios: matrix.length, turns: samples.length, success, drafts: samples.filter(r => r.draft).length,
        p50: percentile(0.5), p95: percentile(0.95), maxRSSKiB: process.resourceUsage().maxRSS,
        heapBefore: before, heapAfter: process.memoryUsage().heapUsed, gc: !!global.gc,
        maxRequest: Math.max(...samples.map(r => r.maxRequest)), maxContext: Math.max(...samples.map(r => r.context)),
        maxBytes: Math.max(...samples.map(r => r.bytes)), requests: samples.reduce((n, r) => n + r.requests, 0),
        calls: samples.reduce((n, r) => n + r.calls, 0), metadata: samples.reduce((n, r) => n + r.metadata, 0),
    }))
    if (!process.argv.includes("--baseline")) assert.equal(success, samples.length)
})
