import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits, type AssistantLimits } from "../../server/ai/assistant-limits.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { TurnOptions, TurnUsage } from "../../server/ai/turn-state.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, readProposal, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const instruction = "分析上报记录，选择合适的明细表生成排查工作台"
const tables = Array.from({ length: 6 }, (_, index) => ({
    name: "reports_" + index,
    columns: Array.from({ length: 40 }, (_, i) => ({
        name: i ? "field_" + i : "id", type: "TEXT", comment: "记录字段说明".repeat(16),
    })),
}))
const inspect = (index: number) => toolCall("describe_dataset", {
    sourceId, tableName: tables[index]!.name,
})
const submit = (index: number, id = sourceId) => readProposal(id, "SELECT id FROM " + tables[index]!.name,
    [{ id: "list", queryId: "q", title: "排查明细", type: "table" }])
const stalled = [inspect(0), inspect(0), inspect(0)]

type Prompt = {
    instruction: string
    results: { ref: string; data: { deferred?: boolean } }[]
}

type Controls = Pick<TurnOptions, "signal" | "record" | "onUsage"> & { isScopeCurrent?: () => boolean }

async function run(steps: object[], overrides: Partial<AssistantLimits> = {}, controls: Controls = {}) {
    const limits = { ...defaultAssistantLimits, stallLimit: 2, ...overrides }
    const calls: string[] = []
    const prepared: string[] = []
    const requests: string[][] = []
    const summaries: unknown[] = []
    let bytes = 0
    let usage: TurnUsage | undefined
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "验收库", engine: "sqlite" }),
        describe: async () => fixtureSchema({ tables, warnings: [] }),
        isScopeCurrent: controls.isScopeCurrent ?? (() => true),
        async prepareRead(query) {
            prepared.push(query.datasourceId)
            return fixturePrepareRead(query)
        },
    }, () => ({
        async request(raw, options) {
            const cost = Buffer.byteLength(JSON.stringify(raw))
            options.beforeSend(cost)
            bytes += cost
            if (options.finishMode === "explanation") {
                assert.deepEqual(options.tools, {})
                summaries.push(raw)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "没有交付新草稿。" }] }
            }
            const prompt = raw as Prompt
            assert.equal(prompt.instruction, instruction)
            requests.push(Object.keys(options.tools))
            const next = steps.shift()
            assert.ok(next, "Unexpected additional model decision")
            if ("recall" in next) {
                const page = prompt.results[Number(next.recall)]
                assert.ok(options.tools.recall_results && page?.data.deferred)
                return toolCall("recall_results", { refs: [page.ref] })
            }
            return next
        },
    }), { limits })
    const blocks = await assistant.turn({
        ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId: randomUUID(),
    }, {
        ...turnOptions, signal: controls.signal, record: controls.record,
        onToolEvent: event => calls.push(event.tool),
        onUsage(report) {
            usage = report
            controls.onUsage?.(report)
        },
    })
    assert.ok(usage)
    assert.equal(usage.requests, requests.length + summaries.length)
    assert.equal(usage.bytes, bytes)
    assert.ok(bytes <= limits.requestKiB * 1024)
    assert.ok(summaries.length <= 1)
    return { blocks, requests, summaries, calls, prepared, usage }
}

test("a stalled lookup still allows direct creation or a different authorized table lookup", async () => {
    for (const extra of [false, true]) {
        const index = extra ? 1 : 0
        const trial = await run([...stalled, ...(extra ? [inspect(1)] : []), submit(index)])
        assert.equal(assertDraft(trial.blocks).queries[0]?.table, tables[index]!.name)
        const offered = trial.requests[stalled.length]!
        for (const tool of ["describe_dataset", "propose_workspace", "organize_context"]) assert.ok(offered.includes(tool))
        assert.deepEqual(trial.calls, extra ? ["describe_dataset", "describe_dataset", "propose_workspace"]
            : ["describe_dataset", "propose_workspace"])
        assert.deepEqual(trial.prepared, [sourceId])
        assert.equal(trial.summaries.length, 0)
    }
})

test("a lookup stall and failed SQL share the correction allowance without prescribing the next tool", async () => {
    const bad = toolCall("validate_query", { sourceId, sql: "SELECT COUNT(*) FROM reports_0" })
    const attempts = [...stalled, bad, bad, bad]
    const retried: string[] = []
    const completed = await run([...attempts, inspect(1), submit(1)], { repairs: 4 }, {
        record(event) {
            if (event.kind === "decision" && event.reason === "retry" && event.tool) retried.push(event.tool)
        },
    })
    assert.deepEqual(retried, ["describe_dataset", "validate_query"])
    assert.deepEqual(completed.calls, ["describe_dataset", "validate_query", "describe_dataset", "propose_workspace"])
    assert.equal(assertDraft(completed.blocks).queries[0]?.table, tables[1]!.name)
    assert.equal(completed.summaries.length, 0)
    const limited = await run([...attempts], { repairs: 3 })
    assert.deepEqual(limited.calls, ["describe_dataset", "validate_query"])
    assert.equal(limited.requests.length, attempts.length)
    assert.ok(!limited.blocks.some(block => block.kind === "draft"))
})

// Six distinct pages return once, then two previously restored pages rotate back in.
const reads = tables.map((_, index) => inspect(index))
const recalls = [0, 1, 2, 3, 4, 5, 0, 1].map(recall => ({ recall }))
const smallWindow = { promptKiB: 24, requestKiB: 512 }

test("eight recalls in a constrained context can end in a draft without re-reading any table", async () => {
    const trial = await run([...reads, ...recalls, submit(1)], smallWindow)
    assert.equal(trial.usage.readDecisions?.filter(d => d.tool === "recall_results").length, 8)
    assert.equal(assertDraft(trial.blocks).queries[0]?.table, tables[1]!.name)
    assert.equal(trial.calls.filter(tool => tool === "describe_dataset").length, tables.length)
    assert.equal(trial.requests.length, reads.length + recalls.length + 1)
    assert.equal(trial.summaries.length, 0)
})

test("repeating the same stalled lookup again ends the loop without another execution", async () => {
    const trial = await run([...stalled, inspect(0)], { modelRequests: 10 })
    assert.equal(trial.requests.length, stalled.length + 1)
    assert.deepEqual(trial.calls, ["describe_dataset"])
    assert.ok(trial.blocks.some(block => (block.kind === "question" || block.kind === "text") && block.blocked))
    assert.doesNotMatch(JSON.stringify(trial.summaries), /reports_0|field_1|"results"/)
})

test("the same request limit permits direct submission but not a fourth decision after a stall", async () => {
    const direct = await run([inspect(0), submit(0)], { modelRequests: 3 })
    assert.equal(assertDraft(direct.blocks).queries[0]?.table, tables[0]!.name)
    const exhausted = await run([...stalled, submit(0)], { modelRequests: 3 })
    assert.equal(exhausted.usage.requests, 3)
    assert.deepEqual(exhausted.calls, ["describe_dataset"])
    assert.ok(!exhausted.blocks.some(block => block.kind === "draft"))
})

test("a change of strategy cannot replenish tool calls or submit another source", async () => {
    const exhausted = await run([...stalled, inspect(1), submit(1)], { toolCalls: 2, modelRequests: 5 })
    assert.deepEqual(exhausted.calls, ["describe_dataset", "describe_dataset"])
    assert.deepEqual(exhausted.prepared, [])
    assert.ok(!exhausted.blocks.some(block => block.kind === "draft"))
    const foreign = await run([...stalled, submit(0, randomUUID())], { modelRequests: 4 })
    assert.equal(foreign.requests.length, 4)
    assert.deepEqual(foreign.prepared, [])
    assert.ok(!foreign.blocks.some(block => block.kind === "draft"))
})

test("lookup recovery spends the configured correction allowance", async () => {
    const disabled = await run([...stalled, submit(0)], { repairs: 0 })
    assert.equal(disabled.requests.length, stalled.length)
    assert.equal(disabled.usage.repair, "none")
    assert.deepEqual(disabled.calls, ["describe_dataset"])
    assert.ok(!disabled.blocks.some(block => block.kind === "draft"))
    const enabled = await run([...stalled, submit(0)], { repairs: 1 })
    assert.equal(enabled.usage.repair, "accepted")
    assert.equal(assertDraft(enabled.blocks).queries[0]?.table, tables[0]!.name)
})

for (const [name, steps, limits] of [
    ["cached lookup", stalled, {}],
    ["explicit recall", [...reads, ...recalls], smallWindow],
] as const) test(`cancellation and revocation after ${name} recovery prevent the next model call`, async () => {
    for (const cancel of [true, false]) {
        const controller = new AbortController()
        let current = true
        let requests = 0
        const pending = run([...steps, submit(0)], limits, {
            signal: controller.signal,
            isScopeCurrent: () => current,
            record(event) {
                if (event.kind !== "decision" || event.reason !== "retry") return
                if (cancel) controller.abort()
                else current = false
            },
            onUsage(report) { requests = report.requests },
        })
        await assert.rejects(pending, { reason: cancel ? "ai_cancelled" : "ai_source_scope_changed" })
        assert.equal(requests, steps.length)
    }
})
