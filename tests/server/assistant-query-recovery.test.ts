import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits, type AssistantLimits } from "../../server/ai/assistant-limits.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { TurnOptions, TurnUsage } from "../../server/ai/turn-state.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, readProposal, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const instruction = "分析上报记录，选择合适的数据表，生成上报量统计工作台"
const inspect = (tableName: string) => toolCall("describe_dataset", { sourceId, tableName })
const validate = (sql: string) => toolCall("validate_query", { sourceId, sql })
const invalid = validate("SELECT COUNT(*) FROM reports")
const stalled = [inspect("reports"), invalid, invalid, invalid]
const count = (table: string) => "SELECT COUNT(*) AS total FROM " + table
const submit = (table: string) => readProposal(sourceId, count(table),
    [{ id: "total", queryId: "q", type: "metric", field: "total", title: "上报量" }])

type Controls = Pick<TurnOptions, "signal" | "record" | "onUsage"> & { isScopeCurrent?: () => boolean }
type Prompt = { recovery?: { instruction: string }; instructionOnReuse?: string; progress?: { lookupStalled?: boolean } }

async function run(steps: object[], overrides: Partial<AssistantLimits> = {}, controls: Controls = {}) {
    const calls: string[] = []
    const prepared: string[] = []
    const prompts: Prompt[] = []
    const offered: string[][] = []
    const summaries: unknown[] = []
    const retries: string[] = []
    let cached = 0
    let usage: TurnUsage | undefined
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, name: "验收库", engine: "sqlite" }),
        describe: async () => fixtureSchema({ warnings: [], tables: ["reports", "archive"].map(name => ({
            name, kind: "table" as const, columns: [{ name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }],
        })) }),
        isScopeCurrent: controls.isScopeCurrent ?? (() => true),
        async prepareRead(query) {
            prepared.push(query.sql)
            return fixturePrepareRead(query)
        },
        execute: async () => assert.fail("A preflight or draft cannot read records"),
    }, () => ({
        async request(raw, options) {
            options.beforeSend(Buffer.byteLength(JSON.stringify(raw)))
            if (options.finishMode === "explanation") {
                assert.deepEqual(options.tools, {})
                summaries.push(raw)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "本轮没有生成可预览的草稿。" }] }
            }
            prompts.push(raw as Prompt)
            offered.push(Object.keys(options.tools))
            const next = steps.shift()
            assert.ok(next, "Unexpected additional model decision")
            return next
        },
    }), { limits: { ...defaultAssistantLimits, stallLimit: 2, ...overrides } })
    const blocks = await assistant.turn({
        ...assistantInput({ instruction, datasourceIds: [sourceId] }), conversationId: randomUUID(),
    }, {
        ...turnOptions, signal: controls.signal,
        onToolEvent: event => calls.push(event.tool),
        record(event) {
            if (event.kind === "decision" && event.tool === "validate_query") {
                if (event.reason === "retry") retries.push(event.tool)
                if (event.reason === "reuse" && event.detail === "same_failure" && event.cached) cached++
            }
            controls.record?.(event)
        },
        onUsage(report) {
            usage = report
            controls.onUsage?.(report)
        },
    })
    assert.ok(usage)
    assert.equal(usage.requests, prompts.length + summaries.length)
    assert.ok(summaries.length <= 1)
    return { blocks, prompts, offered, summaries, retries, calls, cached, prepared, usage }
}

test("a first SQL correction can deliver immediately without triggering a strategy change", async () => {
    const trial = await run([inspect("reports"), invalid, submit("reports")], { repairs: 1 })
    assert.deepEqual(trial.retries, [])
    assert.deepEqual(trial.calls, ["describe_dataset", "validate_query", "propose_workspace"])
    assert.equal(trial.usage.requests, 3)
    assert.equal(assertDraft(trial.blocks).queries[0]?.sql, count("reports"))
})

test("a different valid query supplies its own preflight, without certifying the rejected SQL", async () => {
    const trial = await run([inspect("reports"), invalid, validate(count("reports")), submit("reports")])
    assertDraft(trial.blocks)
    assert.partialDeepStrictEqual(trial.prompts[2], { correctionMemory: [
        { tool: "validate_query", subject: 1, status: "failed", attempts: 1 },
    ] })
    assert.partialDeepStrictEqual(trial.prompts[3], { correctionMemory: [
        { tool: "validate_query", subject: 1, status: "unverified", attempts: 1 },
    ] })
})

for (const [name, table, extra] of [
    ["a corrected preflight", "reports", [validate(count("reports"))]],
    ["a fresh table lookup", "archive", [inspect("archive")]],
    ["direct submission", "reports", []],
] as const) test(`a stalled SQL analysis permits ${name} and a validated draft`, async () => {
    const trial = await run([...stalled, ...extra, submit(table)])
    assert.partialDeepStrictEqual(trial.prompts[2], { validation: [
        { tool: "validate_query", code: "sql_invalid", stage: "analysis", path: ["sql"] },
    ] })
    const repeat = trial.prompts[3]!
    assert.partialDeepStrictEqual(repeat, {
        recovery: { tool: "validate_query", cause: "same_failure" },
        validation: [{ tool: "validate_query", code: "sql_invalid", stage: "analysis", cached: true }],
    })
    assert.match(repeat.recovery!.instruction, /查询|SQL/i)
    assert.ok(!repeat.progress?.lookupStalled)
    assert.doesNotMatch([repeat.recovery!.instruction, repeat.instructionOnReuse].join(""), /(?:连续|重复|反复)(?:查阅|取回|读取)/)
    assert.equal(trial.cached, 2)
    assert.deepEqual(trial.retries, ["validate_query"])
    assert.partialDeepStrictEqual(trial.prompts[stalled.length], { recovery: { tool: "validate_query" } })
    const tools = trial.offered[stalled.length]!
    for (const tool of ["describe_dataset", "validate_query", "propose_workspace", "organize_context"]) assert.ok(tools.includes(tool), tool)
    assert.deepEqual(trial.calls, ["describe_dataset", "validate_query", ...extra.map(step => step.tool), "propose_workspace"])
    assert.ok(trial.prepared.length && trial.prepared.every(sql => sql === count(table)))
    assert.equal(assertDraft(trial.blocks).queries[0]?.sql, count(table))
    assert.equal(trial.usage.repair, "accepted")
    assert.equal(trial.summaries.length, 0)
})

test("one further identical SQL failure stops without running the preflight again", async () => {
    const trial = await run([...stalled, invalid, submit("reports")])
    assert.equal(trial.prompts.length, stalled.length + 1)
    assert.deepEqual(trial.retries, ["validate_query"])
    assert.deepEqual(trial.calls, ["describe_dataset", "validate_query"])
    assert.equal(trial.cached, 3)
    assert.deepEqual(trial.prepared, [])
    assert.ok(trial.blocks.some(block => (block.kind === "question" || block.kind === "text") && block.blocked === "no_progress"))
    assert.ok(!trial.blocks.some(block => block.kind === "draft"))
    assert.partialDeepStrictEqual(trial.summaries[0], {
        failedCheck: { tool: "validate_query", code: "sql_invalid", stage: "analysis", cached: true },
    })
    assert.doesNotMatch(JSON.stringify(trial.summaries), /SELECT|reports|"results"/)
})

test("recovering a failed SELECT cannot authorize a mutation even on an observed table", async () => {
    const sql = "DELETE FROM reports WHERE id = 7"
    // Leave the goal undeclared so a destination mismatch cannot mask a lost SQL operation restriction.
    const read = toolCall("describe_dataset", { sourceId, tableName: "reports" })
    for (const change of [validate(sql), toolCall("propose_sql", { sourceId, sql, destination: "mutation" })]) {
        const trial = await run([read, invalid, invalid, invalid, change])
        assert.deepEqual(trial.retries, ["validate_query"])
        assert.equal(trial.prompts.length, stalled.length + 1)
        assert.deepEqual(trial.calls, ["describe_dataset", "validate_query"])
        assert.deepEqual(trial.prepared, [])
        assert.ok(trial.blocks.some(block => (block.kind === "question" || block.kind === "text") && block.blocked === "validation"))
        assert.ok(!trial.blocks.some(block => block.kind === "sql" || block.kind === "draft"))
        assert.doesNotMatch(JSON.stringify([trial.blocks, trial.summaries]), /DELETE|reports/)
    }
})

test("a SQL strategy change spends the existing correction and request budgets", async () => {
    for (const [limits, decisions] of [[{ repairs: 0 }, 2], [{ repairs: 2 }, 4], [{ modelRequests: 4 }, 4]] as const) {
        const trial = await run([...stalled, submit("reports")], limits)
        assert.equal(trial.prompts.length, decisions)
        assert.deepEqual(trial.retries, [])
        assert.deepEqual(trial.calls, ["describe_dataset", "validate_query"])
        assert.ok(!trial.blocks.some(block => block.kind === "draft"))
    }
    const allowed = await run([...stalled, submit("reports")], { repairs: 3, modelRequests: 5 })
    assert.equal(allowed.usage.requests, 5)
    assert.equal(assertDraft(allowed.blocks).queries[0]?.sql, count("reports"))
})

test("a cancellation or scope revocation on SQL recovery prevents the next request", async () => {
    for (const cancel of [true, false]) {
        const controller = new AbortController()
        let current = true
        let requests = 0
        const pending = run([...stalled, submit("reports")], {}, {
            signal: controller.signal,
            isScopeCurrent: () => current,
            record(event) {
                if (event.kind !== "decision" || event.reason !== "retry" || event.tool !== "validate_query") return
                if (cancel) controller.abort()
                else current = false
            },
            onUsage(report) { requests = report.requests },
        })
        await assert.rejects(pending, { reason: cancel ? "ai_cancelled" : "ai_source_scope_changed" })
        assert.equal(requests, stalled.length)
    }
})
