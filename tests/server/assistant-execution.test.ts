import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"

const first = randomUUID()
const second = randomUUID()
const inspect = (sourceId: string) => toolCall("describe_dataset", { sourceId, tableName: "ledger" })
const invalid = toolCall("validate_query", { sourceId: first, sql: "SELECT unavailable FROM ledger" })
const select = "SELECT id FROM ledger"
const proposal = (sourceId: string, extra = {}) => toolCall("propose_sql", { sourceId, destination: "query", sql: select, ...extra })
const restart = toolCall("replan", {})

function databases() {
    const db = new Map<string, DatabaseSync>([first, second].map((key, index) => {
        const database = new DatabaseSync(":memory:")
        database.exec("CREATE TABLE ledger(id INTEGER PRIMARY KEY)")
        database.prepare("INSERT INTO ledger VALUES (?)").run(index + 1)
        return [key, database] as const
    }))
    const sources: GenerationSources = {
        getPublic: id => ({ id, engine: "sqlite", name: id === first ? "A" : "B" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "ledger", kind: "table" as const,
            columns: [{ name: "id", type: "INTEGER", primaryKeyPosition: 1 }] }] }),
        isScopeCurrent: () => true,
        prepareRead: async ({ datasourceId, sql }) => ({
            columns: db.get(datasourceId)!.prepare(sql!).columns().map(({ name, type }) => ({ name, type: type ?? "" })),
        }),
    }
    return { sources, db, close: () => { for (const database of db.values()) database.close() } }
}

test("changing only the source order preserves a verified SELECT, removing a source does not", async t => {
    const { sources, close } = databases()
    t.after(close)
    const requests: string[] = []
    const steps: object[] = [inspect(first), proposal(first),
        { kind: "finish", blocks: [{ kind: "text", text: "ok" }] },
        { kind: "finish", blocks: [{ kind: "text", text: "ok" }] }]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            requests.push(JSON.stringify(context))
            return steps.shift()
        },
    }))
    let dialogueRef: string | undefined
    const conversationId = randomUUID()
    const run = (datasourceIds: string[]) => assistant.turn({
        ...assistantInput({ instruction: "继续", datasourceIds }), conversationId, dialogueRef,
    }, { ...turnOptions, onDialogue(next) { dialogueRef = next } })
    assert.equal((await run([first, second]))[0]?.kind, "sql")
    await run([second, first])
    assert.ok(requests.at(-1)?.includes(select))
    await run([second])
    assert.ok(!requests.at(-1)?.includes(select))
})

test("fresh preflight, replan and explicit new destination release old read bindings but never promote a read to a mutation", async t => {
    const { sources, db, close } = databases()
    t.after(close)
    async function run(steps: object[]) {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, { tools }) {
                assert.ok(tools.replan && tools.describe_dataset && tools.list_datasets)
                if (JSON.stringify(context).includes("SELECT unavailable")) {
                    assert.partialDeepStrictEqual(context,{submitted:{sql:"SELECT unavailable FROM ledger"}})
                }
                assert.ok(steps.length)
                return steps.shift()
            },
        }))
        const [block] = await assistant.turn(assistantInput({ instruction: "对照两本账", datasourceIds: [first, second] }), turnOptions)
        assert.equal(steps.length, 0)
        return block
    }
    for (const path of [
        [toolCall("validate_query", { sourceId: first, sql: select }), proposal(second)],
        [proposal(second)],
        [restart, proposal(second)],
    ]) {
        const block = await run([inspect(first), inspect(second), invalid, ...path])
        assert.ok(block?.kind === "sql" && block.sourceId === second)
        assert.equal(db.get(block.sourceId)!.prepare(block.sql).get()?.id, 2)
    }
    for (const path of [[], [restart]]) {
        const mutation = proposal(second, { destination: "mutation", sql: "DELETE FROM ledger WHERE id=2" })
        const blocked = await run([inspect(first), inspect(second), invalid, ...path, mutation])
        assert.ok(blocked?.kind === "question" && blocked.blocked === "validation")
    }
    const unseen = proposal(second)
    const denied = await run([inspect(first), invalid, unseen, unseen, unseen])
    assert.ok(denied?.kind === "question" && denied.blocked === "no_progress")
    const stalled = await run([restart, restart, restart])
    assert.ok(stalled?.kind === "question" && stalled.blocked === "no_progress")
})

test("different SQL diagnostics use the configured correction allowance and only delivery marks the repair accepted", async t => {
    const { sources, db, close } = databases()
    t.after(close)
    const steps = [inspect(first), invalid, proposal(first, { sql: "SELECT COUNT(*) FROM ledger" }),
        proposal(first, { sql: "SELECT COUNT(*) AS total FROM ledger" })]
    const prompts: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) { prompts.push(JSON.stringify(context)); return steps.shift() },
    }))
    let repair
    const [block] = await assistant.turn(assistantInput({ instruction: "总数", datasourceIds: [first] }),
        { ...turnOptions, onUsage: usage => { repair = usage.repair } })
    assert.ok(block?.kind === "sql" && block.sourceId === first)
    assert.equal(db.get(first)!.prepare(block.sql).get()?.total, 1)
    assert.match(prompts[2]!, /字段/)
    assert.match(prompts[3]!, /AS/)
    assert.equal(repair, "accepted")
})

test("native and catalog adapters give the same tool diagnostics and spend the same bounded calls", async t => {
    const { sources, close } = databases()
    t.after(close)
    for (const provider of ["deepseek", "openai", "custom"] as const) {
        for (const toolCalls of [2, 3]) {
            const initial = inspect(first)
            const steps = [{ ...initial, args: { ...initial.args, delivery: { goal: "query", requirements: [{ requirement: "查询记录" }] } } },
                proposal(first, { title: "x".repeat(125) }), proposal(first)]
            const prompts: { validation?: unknown }[] = []
            const transport = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
                const { messages } = JSON.parse(String(init.body))
                prompts.push(JSON.parse(messages[1].content))
                const step = steps.shift()!
                return Response.json(provider === "custom" ? chatToolReply(step, "assistant_step") : chatToolReply(step.args, step.tool))
            })
            const events: string[] = []
            const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
                provider, model: "test", baseUrl: "https://mock.invalid", apiKey: "test",
            }), { limits: { ...defaultAssistantLimits, toolCalls } })
            const [block] = await assistant.turn(assistantInput({ instruction: "查询", datasourceIds: [first] }),
                { ...turnOptions, onToolEvent: event => events.push(event.code) })
            transport.mock.restore()
            assert.equal(prompts.length, 3) // Exhaustion still permits a final explanation.
            assert.deepEqual(events, toolCalls === 2 ? ["ok", "invalid_input"] : ["ok", "invalid_input", "ok"])
            if (toolCalls === 2) {
                assert.partialDeepStrictEqual(prompts[2], { purpose: "explain_failure", stopped: "tools" })
                assert.ok(block?.kind === "question" && block.blocked)
            } else {
                assert.ok(block?.kind === "sql" && block.sql === select)
                assert.partialDeepStrictEqual(prompts[2]!.validation, [{ code: "too_big", path: ["title"], constraint: { maximum: 120 }, tool: "propose_sql" }])
                assert.doesNotMatch(JSON.stringify(prompts), /x{125}/)
            }
        }
    }
})

test("repeated diagnostics admit every distinct SQL revision and keep the last submitted statement", async t => {
    const { sources, db, close } = databases()
    t.after(close)
    const sql = "SELECT id FROM ledger WHERE id = :wanted"
    const steps = [inspect(first), proposal(first, { sql: "SELECT absent0 FROM ledger" }),
        ...[1, 2, 3, 4, 5].map(revision => toolCall("repair_proposal", { revision,
            edits: [{ op: "set", path: ["sql"], value: "SELECT absent" + revision + " FROM ledger" }] })),
        toolCall("repair_proposal", { revision: 6, edits: [
            { op: "set", path: ["sql"], value: sql }, { op: "set", path: ["parameters"], value: { wanted: 1 } },
        ] })]
    const prompts: string[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) { prompts.push(JSON.stringify(context)); return steps.shift() },
    }), { limits: { ...defaultAssistantLimits, stallLimit: 1 } })
    const [block] = await assistant.turn(assistantInput({ instruction: "调整", datasourceIds: [first] }), turnOptions)
    assert.equal(prompts.length, 8)
    for (let i = 0; i < 6; i++) {
        assert.match(prompts[i + 2]!, new RegExp("SELECT absent" + i + " FROM ledger"))
        assert.match(prompts[i + 2]!, /validation/)
    }
    assert.ok(block?.kind === "sql" && block.sql === sql)
    assert.deepEqual(block.parameters, { wanted: 1 })
    assert.equal(db.get(first)!.prepare(block.sql).get({ wanted: 1 })?.id, 1)
})

test("replanning after distinct failed proposals is allowed, cycling old submissions reuses their rejection", async t => {
    const { sources, close } = databases()
    t.after(close)
    const a = proposal(first, { sql: "SELECT absent FROM ledger" })
    const b = proposal(first, { sql: "SELECT missing FROM ledger" })
    for (const cycle of [false, true]) {
        const steps = [inspect(first), a, restart, b, restart, cycle ? a : proposal(first)]
        const events: string[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request() { return steps.shift() },
        }), { limits: { ...defaultAssistantLimits, stallLimit: 1 } })
        const [block] = await assistant.turn(assistantInput({ instruction: "查询", datasourceIds: [first] }),
            { ...turnOptions, onToolEvent: event => events.push(event.code) })
        assert.equal(steps.length, 0)
        assert.equal(events.length, cycle ? 3 : 4)
        if (cycle) assert.ok(block?.kind === "question" && block.blocked === "no_progress")
        else assert.ok(block?.kind === "sql" && block.sql === select)
    }
})

test("token reservations are settled once and missing reports cannot replenish quota", () => {
    const budget = new TurnBudget({ ...defaultAssistantLimits, inputTokens: 50, outputTokens: 10 })
    budget.reserve(40)
    budget.tokens({ inputTokens: 20, outputTokens: 4 })
    budget.tokens({ inputTokens: 0, outputTokens: 0 })
    assert.equal(budget.remainingOutputTokens, 6)
    assert.throws(() => budget.reserve(31))
    assert.equal(budget.stopped, "inputTokens")
    const missing = new TurnBudget({ ...defaultAssistantLimits, outputTokens: 10 })
    missing.reserve(30)
    missing.tokens({ inputTokens: 6 })
    assert.throws(() => missing.begin({}))
    assert.equal(missing.stopped, "outputTokens")
})
