import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { assistantInput, finishDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const table = "表_" + randomUUID()
const field = "字段_" + randomUUID()
const marker = "never-replay-" + randomUUID()
const input = assistantInput({ instruction: "让我查看列表", datasourceIds: [id] })
const describe = toolCall("describe_dataset", { sourceId: id, tableName: table })
const query = { id: "q", datasourceId: id, table, fields: [field] }
const component = { id: "c", type: "table", title: "明细", queryId: "q" }
const incomplete = { version: 2, queries: [query], components: [component], description: marker }
const complete = { ...incomplete, title: "列表", description: "" }
const propose = (candidate: object, mode = "create") => toolCall("propose_workspace", { mode, candidate })

function fixture(steps: unknown[], options: { drift?: boolean; size?: number } = {}) {
    const sent: string[] = []
    const log: unknown[] = []
    let reads = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
        isScopeCurrent: () => true,
        describe: async () => ({
            preferences: emptyDatasourcePreferences(), warnings: [],
            tables: [{ name: table, columns: [{ name: field, type: options.drift && reads++ ? "INTEGER" : "TEXT" }] }],
        }),
    }, () => ({
        async request(context, { beforeSend }) {
            const wire = JSON.stringify(context)
            beforeSend(options.size ?? Buffer.byteLength(wire))
            sent.push(wire)
            return steps[sent.length - 1]
        },
    }))
    function run(overrides: Partial<TurnOptions> = {}) {
        return assistant.turn(input, {
            ...turnOptions,
            onToolEvent: (event) => log.push(event),
            onDraftRejected: (issues) => log.push(issues),
            onUsage: (usage) => log.push(usage),
            ...overrides,
        })
    }
    return { sent, log, run }
}

test("a single checked correction keeps verified facts and never replays failed input or raw errors", async () => {
    const { run, sent, log } = fixture([describe, propose(incomplete), propose(complete), finishDraft("r3")])
    const [draft] = await run()
    assert.ok(draft?.kind === "draft" && draft.document.title === "列表")
    assert.equal(sent.length, 4)
    assert.ok(!JSON.stringify({ sent, log }).includes(marker))
    const corrected = JSON.parse(sent[2]!)
    assert.deepEqual(corrected.repair, { mode: "create", issues: [{ code: "invalid_document", path: ["title"] }] })
    assert.deepEqual(corrected.results.map((r: { ref: string }) => r.ref), ["r1"])
    assert.ok(sent[2]!.includes(field))
    assert.deepEqual(log.at(-1), {
        requests: 4, bytes: sent.reduce((sum, item) => sum + Buffer.byteLength(item), 0), repair: "accepted",
    })
})

test("a second failure, switching mode or redirecting a correction never triggers another request", async () => {
    for (const next of [propose(incomplete), propose(complete, "replace"), describe, finishDraft("r1")]) {
        const { run, sent } = fixture([describe, propose(incomplete), next])
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
        assert.equal(sent.length, 3)
    }
})

test("no correction on a forbidden binding, including when a required title is also missing", async () => {
    for (const doc of [complete, incomplete]) {
        const { run, sent } = fixture([describe, propose({ ...doc, queries: [{ ...query, fields: ["unknown"] }] })])
        await assert.rejects(run(), { reason: "ai_invalid_workspace" })
        assert.equal(sent.length, 2)
    }
})

test("a schema change, cancellation or cumulative transport budget can prevent a correction", async () => {
    const steps = [describe, propose(incomplete), propose(complete)]
    const altered = fixture(steps, { drift: true })
    await assert.rejects(altered.run(), { reason: "ai_source_scope_changed" })
    assert.equal(altered.sent.length, 2)
    const expensive = fixture(steps, { size: 500_000 })
    await assert.rejects(expensive.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(expensive.sent.length, 2)
    const stop = new AbortController()
    const cancelled = fixture(steps)
    await assert.rejects(cancelled.run({ signal: stop.signal, onDraftRejected: () => stop.abort() }), { reason: "ai_cancelled" })
    assert.equal(cancelled.sent.length, 2)
    await assert.rejects(cancelled.run(), { reason: "ai_invalid_workspace" })
    assert.equal(cancelled.sent.length, 3)
})

test("a repeated read can reuse its verified result once and cannot spin or rerun the same tool", async () => {
    const again = toolCall("describe_dataset", { tableName: table, sourceId: id })
    const { run, sent, log } = fixture([describe, again, describe])
    await assert.rejects(run(), { reason: "ai_no_progress" })
    assert.equal(sent.length, 3)
    assert.deepEqual(JSON.parse(sent[2]!).reuse, { tool: "describe_dataset", ref: "r1" })
    assert.equal(log.length, 2)
    const recovered = fixture([describe, again, propose(complete), finishDraft("r3")])
    assert.equal((await recovered.run())[0]?.kind, "draft")
    assert.equal(recovered.sent.length, 4)
    assert.equal(JSON.parse(recovered.sent[3]!).reuse, undefined)
    const stale = fixture([describe, again, propose(complete)], { drift: true })
    await assert.rejects(stale.run(), { reason: "ai_source_scope_changed" })
    assert.equal(stale.sent.length, 2)
    const accepted = fixture([describe, propose(complete), propose(complete)])
    assert.equal((await accepted.run())[0]?.kind, "draft")
    assert.equal(accepted.log.length, 3)
    const corrected = fixture([describe, propose(incomplete), propose(complete), propose(complete)])
    assert.equal((await corrected.run())[0]?.kind, "draft")
    assert.equal(corrected.sent.length, 4)
})

test("eight tools leave exactly one send for finishing and no room for late repair", async () => {
    const lookups = Array.from({ length: 9 }, (_, cursor) => toolCall("list_datasets", { cursor }))
    const exhausted = fixture(lookups)
    await assert.rejects(exhausted.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(exhausted.sent.length, 9)
    const late = fixture([describe, ...lookups.slice(0, 6), propose(incomplete)])
    await assert.rejects(late.run(), { reason: "ai_tool_budget_exhausted" })
    assert.equal(late.sent.length, 8)
})

test("a missing control label can be corrected but no other call may follow a successful correction", async () => {
    const controls = [{ id: "x", field, operator: "eq", valueType: "text" }]
    const unlabeled = { ...complete, components: [{ ...component, controls }] }
    const fixed = { ...complete, components: [{ ...component, controls: [{ ...controls[0], label: "筛选" }] }] }
    const { run, sent } = fixture([describe, propose(unlabeled), propose(fixed), describe])
    await assert.rejects(run(), { reason: "ai_invalid_workspace" })
    assert.deepEqual(JSON.parse(sent[2]!).repair.issues[0].path, ["components", 0, "controls", 0, "label"])
    assert.equal(sent.length, 4)
})
