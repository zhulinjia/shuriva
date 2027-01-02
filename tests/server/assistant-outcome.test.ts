import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantResponseSchema, assistantTurnSchema, taskBlocker, type AssistantResponse, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { modelOperations } from "../../server/ai/schemas/proposal-parameters.js"
import { ServiceError } from "../../server/errors.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const offline = randomUUID()
const denied = randomUUID()
const tableTarget = { sourceId, tableName: "payments" }
const describe = toolCall("describe_dataset", tableTarget)
const sql = "SELECT id FROM payments"
const submit = toolCall("propose_workspace", { create: { title: "充值订单", queries: [{ id: "sql", datasourceId: sourceId, sql }], components: [{ type: "table", id: "result", title: "充值订单", queryId: "sql" }] } })
const goal = "我想知道每天的充值订单数"
const answer = (text: string) => ({ kind: "finish", blocks: [{ kind: "text", text }] })
const question = (text: string) => ({ kind: "finish", blocks: [{ kind: "question", text }] })
const claim = answer("已经保存，共有 91237 笔。")
function request() {
    return { ...assistantInput({ instruction: goal, datasourceIds: [sourceId] }), conversationId: randomUUID() }
}

function fixture() {
    const inputs: object[] = []
    const steps: object[] = []
    const assistant = new WorkspaceAssistant({
        getPublic: id => ({ id, engine: "sqlite", name: id === sourceId ? "充值库" : "不可用的来源" }),
        describe: async id => {
            if (id === offline) throw new ServiceError("unavailable", "driver-private")
            if (id !== sourceId) throw new ServiceError("forbidden", "policy-private")
            return fixtureSchema({ warnings: [], tables: ["payments", "private_sibling"].map(name =>
                ({ name, kind: "table" as const, columns: [{ name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }, { name: "paid_at", type: "DATETIME" }] })) })
        },
        isScopeCurrent: () => true,
        prepareRead: fixturePrepareRead,
    }, () => ({
        async request(context, options) {
            inputs.push(context as object)
            const step = steps.shift() ?? claim
            if ("wire" in step && step.wire === true) {
                const adapter = await modelDecision(context, options, "native")
                return adapter.calls([{ toolName: "propose_sql", input: {}, invalid: true }])
            }
            return step
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 2 } })
    async function run(input: AssistantTurn, ...sequence: object[]) {
        steps.splice(0, steps.length, ...sequence)
        let feedback: AssistantResponse["feedback"]
        let dialogueRef: string | undefined
        const blocks = await assistant.turn(assistantTurnSchema.parse(input), {
            ...turnOptions, onDialogue(value) { dialogueRef = value }, onFeedback(value) { feedback = value },
        })
        return assistantResponseSchema.parse({ requestId: input.requestId, traceId: randomUUID(), blocks, dialogueRef, feedback })
    }
    return { run, inputs }
}

test("a prose finish cannot replace a rejected draft, a rejected SQL query or a successful preflight", async () => {
    for (const attempt of [
        toolCall("propose_workspace", { create: { title: "", queries: [], components: [] } }),
        toolCall("propose_sql", { sourceId, sql: "SELECT hidden FROM payments", destination: "query" }),
        toolCall("validate_query", { sourceId, sql }),
        toolCall("validate_query", { sourceId, sql: "DELETE FROM payments WHERE id=1" }),
    ]) {
        const { run } = fixture()
        const result = await run(request(), describe, attempt, claim)
        assert.ok(taskBlocker(result.blocks))
        assert.ok(result.dialogueRef)
        assert.equal(result.feedback && "resumable" in result.feedback, false)
        assert.doesNotMatch(JSON.stringify(result.blocks), /91237|hidden|candidate|queryId|DELETE FROM/)
        if (attempt.tool === "validate_query") assert.match(JSON.stringify(result.blocks), /预检|写入语句/)
    }
})

test("malformed envelopes, rejected batches and native adapter errors cannot be followed by prose receipts", async () => {
    for (const attempt of [
        { kind: "metadata", calls: [describe, toolCall("propose_workspace", { mode: "create" })] },
        { ...submit, unexpected: "extra" },
        { wire: true },
    ]) {
        const { run } = fixture()
        const result = await run(request(), attempt, claim)
        assert.ok(taskBlocker(result.blocks))
        assert.doesNotMatch(JSON.stringify(result.blocks), /91237|已经保存/)
        assert.ok(result.dialogueRef)
    }
})

test("a mutation preflight or incomplete write cannot carry the original instruction into future turns", async () => {
    for (const step of [
        toolCall("validate_query", { sourceId, sql: "DELETE FROM payments WHERE id=1" }),
        toolCall("validate_query", { sourceId, sql: "DELETE FROM payments WHERE missing=42" }),
        toolCall("propose_sql", { sourceId, sql: "DELETE FROM payments WHERE id=1" }),
    ]) {
        const { run, inputs } = fixture()
        const top = { ...request(), instruction: "private-write-instruction" }
        const result = await run(top, describe, step, step, step)
        assert.ok(taskBlocker(result.blocks))
        assert.ok(result.dialogueRef)
        assert.partialDeepStrictEqual(result.blocks.at(-1), { privateContext: true })
        assert.doesNotMatch(JSON.stringify(result.blocks), /可重试|直接恢复/)
        await run({ ...top, dialogueRef: result.dialogueRef, instruction: "新的要求" }, answer("说明"))
        assert.doesNotMatch(JSON.stringify(inputs.at(-1)), /private-write-instruction/)
    }
})

test("an unresolved proposal can lead to a real question without a success claim next to it", async () => {
    const { run } = fixture()
    const choice = question("要统计哪些状态？")
    const response = await run(request(), describe, toolCall("validate_query", { sourceId, sql }),
        { kind: "finish", blocks: [...claim.blocks, ...choice.blocks] })
    assert.equal(response.blocks.length, 1)
    assert.partialDeepStrictEqual(response.blocks[0], { kind: "question", modelText: true })
    assert.doesNotMatch(JSON.stringify(response.blocks), /91237|topic/)
})

test("one unavailable source is disclosed on the draft itself and never sent by name to the model", async () => {
    const { run, inputs } = fixture()
    const response = await run({ ...request(), datasourceIds: [sourceId, offline, denied] }, describe, submit)
    assert.equal(response.blocks[0]?.kind, "draft")
    assert.equal(response.feedback?.partial, true)
    assert.equal(response.feedback?.notices.length, 2)
    assert.match(JSON.stringify(response.feedback), /不可用的来源.*连接.*权限/)
    assert.doesNotMatch(JSON.stringify(response.feedback), /driver-private|policy-private/)
    assert.doesNotMatch(JSON.stringify(inputs), /不可用的来源|driver-private|policy-private/)
    await assert.rejects(run({ ...request(), datasourceIds: [denied, randomUUID()] }),
        { code: "forbidden", reason: "ai_sources_restricted", message: /读取权限.*接口授权/ })
    await assert.rejects(run({ ...request(), datasourceIds: [denied, offline] }),
        { code: "forbidden", reason: "ai_sources_restricted", message: /权限和连接/ })
})

test("a restricted table survives entry into edit mode and cannot be combined with a different component", async () => {
    const { run, inputs } = fixture()
    const input = { ...request(), tableTarget }
    const created = await run(input, describe, submit)
    const draft = created.blocks[0]
    assert.ok(draft?.kind === "draft" && created.dialogueRef)
    const edit = { ...assistantInput({ instruction: "查看结构", datasourceIds: [sourceId], current: draft.document }),
        conversationId: input.conversationId, dialogueRef: created.dialogueRef, resumeTable: true as const }
    await run(edit, toolCall("list_datasets", {}), answer("可以查看结构。"))
    assert.doesNotMatch(JSON.stringify(inputs), /private_sibling/)
    assert.partialDeepStrictEqual(inputs.at(-1), { selection: tableTarget })
    assert.equal(assistantTurnSchema.safeParse({ ...edit, editor: { ...edit.editor, targetComponentId: "table" } }).success, false)
})

test("the model receives the earlier answer and may ask about a similar field without a wording veto", async () => {
    const { run, inputs } = fixture()
    const first = request()
    const ask = await run(first, question("按哪个日期统计？"))
    const second = await run({ ...first, instruction: "按付款时间", dialogueRef: ask.dialogueRef }, question("退款选择哪种日期？"))
    assert.equal(taskBlocker(second.blocks), undefined)
    assert.partialDeepStrictEqual(second.blocks[0], { kind: "question", modelText: true })
    const retry = { ...first, instruction: "继续", dialogueRef: second.dialogueRef }
    const third = await run(retry, ...Array(4).fill(describe))
    assert.ok(third.dialogueRef && taskBlocker(third.blocks))
    const again = await run({ ...retry, dialogueRef: third.dialogueRef }, answer("尚未生成结果"))
    assert.ok(again.dialogueRef)
    assert.partialDeepStrictEqual(inputs.at(-1), { dialogue: [{ user: goal }, { user: "按付款时间" }, { user: "继续" }] })
    const sent = inputs.length
    await assert.rejects(run({ ...retry, dialogueRef: "invalid" }), { reason: "ai_dialogue_unavailable" })
    await assert.rejects(run({ ...retry, conversationId: randomUUID() }), { reason: "ai_dialogue_unavailable" })
    assert.equal(inputs.length, sent)
})

test("changing the subject retains history until the user starts a separate conversation", async () => {
    const { run, inputs } = fixture()
    const input = request()
    const first = await run(input, question("统计哪种状态？"))
    const next = await run({ ...input, instruction: "成功", dialogueRef: first.dialogueRef }, question("用哪个时间字段？"))
    const other = await run({ ...input, instruction: "查看商品", dialogueRef: next.dialogueRef }, answer("说明"))
    await run({ ...input, instruction: "回到充值，统计过去七天", dialogueRef: other.dialogueRef }, answer("说明"))
    assert.partialDeepStrictEqual(inputs.at(-1), { dialogue: [{ user: goal }, { user: "成功" }, { user: "查看商品" }] })
    await run({ ...request(), instruction: "查看商品" }, answer("说明"))
    assert.doesNotMatch(JSON.stringify(inputs.at(-1)), /充值订单|统计哪种状态/)
})

test("a clarification or refusal cannot follow another action in a batch and bypass the question checks", () => {
    const action = { type: "component.update", componentId: "list", changes: { title: "付款明细" } }
    for (const step of [
        { kind: "clarify", question: "按哪个日期统计？" },
        { kind: "unsupported", reason: "已保存" },
        { kind: "other" },
    ]) {
        assert.equal(modelOperations.safeParse({ operations: [step] }).success, false)
        for (const actions of [[action, step], [step, action]]) {
            assert.equal(modelOperations.safeParse({ operations: actions }).success, false)
        }
    }
})

test("similar questions remain visible in the same editing conversation", async () => {
    const { run } = fixture()
    const creation = await run(request(), describe, submit)
    const draft = creation.blocks[0]
    assert.ok(draft?.kind === "draft")
    const edit = { ...assistantInput({ instruction: goal, datasourceIds: [sourceId], current: draft.document }),
        conversationId: randomUUID() }
    const step = question("按哪个日期统计？")
    const first = await run(edit, step)
    const second = await run({ ...edit, instruction: "改查每天的退款", dialogueRef: first.dialogueRef }, step)
    assert.equal(taskBlocker(second.blocks), undefined)
    assert.partialDeepStrictEqual(second.blocks[0], { kind: "question", modelText: true })
    const third = await run({ ...edit, instruction: "按退款时间", dialogueRef: second.dialogueRef },
        step)
    assert.partialDeepStrictEqual(third.blocks[0], { kind: "question", modelText: true })
})

test("malformed private operations cannot become a resumable task even before the first repair", async () => {
    const { run } = fixture()
    const created = await run(request(), describe, submit)
    const draft = created.blocks[0]
    assert.ok(draft?.kind === "draft")
    const input = { ...assistantInput({ instruction: "private-condition", datasourceIds: [sourceId], current: draft.document }),
        conversationId: randomUUID() }
    for (const step of [
        toolCall("plan_transform", { field: "missing" }),
        toolCall("plan_workspace", { actions:[{ kind:"displayRule", result:"private-condition" }] }),
        toolCall("replan", {}),
        toolCall("apply_field_dictionary", { result:"private-condition" }),
        toolCall("inspect_field", { correction:null }),
        { kind: "metadata", calls: [describe, toolCall("propose_sql", { destination: "mutation" })] },
    ]) {
        const result = await run(input, step, step, step)
        assert.ok(taskBlocker(result.blocks))
        assert.ok(result.dialogueRef)
        assert.partialDeepStrictEqual(result.blocks.at(-1), { privateContext: true })
        assert.doesNotMatch(JSON.stringify(result), /private-condition/)
    }
})

test("a retry that needs a business choice still requires review on the eventual edit", async () => {
    const { run } = fixture()
    const created = await run(request(), describe, submit)
    const draft = created.blocks[0]
    assert.ok(draft?.kind === "draft")
    const edit = { ...assistantInput({ instruction: "修改标题", datasourceIds: [sourceId], current: draft.document }),
        conversationId: randomUUID() }
    const stopped = await run(edit, describe, describe, describe, describe)
    assert.ok(taskBlocker(stopped.blocks))
    assert.ok(stopped.dialogueRef)
    const clarify = await run({ ...edit, instruction: "继续", dialogueRef: stopped.dialogueRef },
        question("新标题用什么名称？"))
    const ask = clarify.blocks[0]
    assert.ok(ask?.kind === "question" && !ask.choicesRef)
    const next = { ...edit, instruction: "付款明细", dialogueRef: clarify.dialogueRef }
    assert.equal(assistantTurnSchema.safeParse({ ...next, taskAction: "new" }).success, false)
    const result = await run(next, toolCall("propose_workspace", { operations: [
        { type: "component.update", componentId: draft.document.components[0]!.id, changes: { title: "付款明细" } },
    ] }))
    assert.equal(result.blocks[0]?.kind, "draft")
    assert.equal(result.feedback?.reviewEdit, true)
})

test("a failed write proposal stays private and cannot be retried or replayed as a new task", async () => {
    const { run, inputs } = fixture()
    const bad = toolCall("propose_sql", { sourceId, sql: "DELETE FROM payments WHERE unseen=42", destination: "mutation" })
    const input = request()
    const first = await run({ ...input, instruction: "private-instruction" }, describe, bad, bad, bad)
    assert.ok(taskBlocker(first.blocks))
    assert.ok(first.dialogueRef)
    const message = first.blocks.at(-1)
    assert.ok(message?.kind === "question" && message.privateContext)
    assert.doesNotMatch(JSON.stringify(first), /private-instruction|无需重述|已保留本次/)
    await run({ ...input, dialogueRef: first.dialogueRef }, answer("说明"))
    assert.doesNotMatch(JSON.stringify(inputs.at(-1)), /private-instruction/)
})

test("delivery, follow-ups and degraded scope have separate outcomes and only approved diagnostic details persist", async t => {
    const reports: AssistantTrace[] = []
    const diagnostics = new TurnDiagnostics(undefined, report => reports.push(report))
    t.after(() => diagnostics.dispose())
    const { run } = fixture()
    const input = request()
    const text = await run(input, answer("普通解释"))
    const draft = await run(input, describe, submit)
    assert.partialDeepStrictEqual(text.blocks[0], { kind: "text", modelText: true })
    const followUp = { ...draft, blocks: [...draft.blocks, { kind: "question" as const, text: "还需要图表吗？", options: [] }] }
    const live = diagnostics.start("session", input.requestId, text.traceId)
    for (let i = 0; i < 20; i++) live.tool({ tool: "describe_dataset", code: "ok", elapsedMs: i })
    live.finish("blocked", "repeat_read")
    const report = diagnostics.read("session", input.requestId, text.traceId)
    assert.equal(report?.tools.length, 20)
    assert.equal(report?.tools[0]?.elapsedMs, 0)
    assert.equal(report?.reason, "repeat_read")
    assert.equal(report?.tools.at(-1)?.elapsedMs, 19)
    const timeline = diagnostics.track(input, text.traceId)
    timeline.record({ kind: "decision", reason: "correction", tool: "validate_query", issue: "private-sql", stage: "analysis" })
    assert.equal(timeline.complete(text), "answer")
    assert.equal(diagnostics.track(input, draft.traceId).complete(followUp), "succeeded")
    assert.equal(diagnostics.track(input, draft.traceId).complete({ ...followUp,
        feedback: { action: "none", partial: true, notices: ["private-source"] } }), "succeeded")
    for (const status of ["in_progress", "skipped", "paused", "cancelled"] as const) {
        const taskProgress = { items: [{ id: "s", requirement: "核对", status }] }
        assert.equal(diagnostics.track(input, randomUUID()).complete({ ...followUp,
            feedback: { action: "none", notices: [], taskProgress } }), "partial")
    }
    assert.partialDeepStrictEqual(reports[1], { outcome: "draft", delivery: "draft", followUp: true })
    assert.partialDeepStrictEqual(reports[2], { outcome: "draft", delivery: "draft", followUp: true, notices: 1 })
    assert.partialDeepStrictEqual(reports[3], { outcome: "partial", delivery: "draft", followUp: true })
    assert.doesNotMatch(JSON.stringify(reports), /private-sql|private-source|普通解释|充值订单/)
    assert.partialDeepStrictEqual(reports[0]?.events[0]?.event, { tool: "validate_query", stage: "analysis" })
})
