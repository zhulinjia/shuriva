import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { MAX_DIALOGUE_REF } from "../../shared/assistant-limits.js"
import { assistantResponseSchema, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { EvidenceReferences } from "../../server/ai/evidence-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { modelStepSchema } from "../../server/ai/schemas/model-output.js"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const request = (instruction: string, dialogueRef?: string) =>
    ({ ...assistantInput({ instruction, datasourceIds: [id] }), conversationId, dialogueRef })
const sources = {
    getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
    describe: async () => ({
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: ["a", "b"].map(name => ({ name, columns: [{ name: "c", type: "TEXT" }] })),
    }),
    isScopeCurrent: () => true,
}
const goal = "查看上周登记的客户"
const blocked: AssistantBlock = { kind: "text", text: "未获得新的可用信息。", refs: [], blocked: "repeat_read" }
const question: AssistantBlock = { kind: "question", text: "按哪个地区筛选？", options: [] }
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "名单", queries: [{ id: "q", datasourceId: id, table: "a", fields: ["c"] }],
    components: [{ id: "list", queryId: "q", type: "table", title: "客户" }],
})

async function fixture() {
    const refs = new EvidenceReferences()
    const signal = new AbortController().signal
    const scope = await prepareSources(sources, new Set([id]), signal)
    const narrow = await prepareSources(sources, new Set([id]), signal, { sourceId: id, tableName: "a" })
    return (input: AssistantTurn, session = "session") => openDialogue(refs, session, input, input.tableTarget ? narrow : scope)
}

test("only submitted conditions resume across interruptions, even when the browser reloads", async () => {
    const open = await fixture()
    const first = open(request(goal)).finish([question])
    const second = open({ ...request("华东", first), continuation: { goal } })
    assert.equal(second.question, question.text)
    const retry = open(request("重试", second.finish([blocked])))
    assert.deepEqual(retry.pending, { goal, clarification: "华东" })
    assert.equal(retry.context.pendingTask?.reason, "repeat_read")
    assert.equal(retry.question, undefined)
    const supplement = open(request("补充，按名称排序", retry.finish([blocked], undefined, "resume")))
    assert.deepEqual(supplement.pending, retry.pending)
    const again = open(request("继续", supplement.finish([{ ...question, blocked: "validation" }], undefined, "supplement")))
    assert.deepEqual(again.pending, { goal, clarification: "华东\n补充，按名称排序" })
    assert.equal(again.context.pendingTask?.reason, "validation")
    const result = again.finish([{ kind: "draft", mode: "create", document: draft }])
    const completed = open(request("继续", result))
    assert.equal(completed.pending, undefined)
    assert.equal(completed.context.pendingTask, undefined)
})

test("an unrelated task never acquires the interrupted task's constraints", async () => {
    const open = await fixture()
    const first = open(request(goal)).finish([blocked])
    for (const instruction of ["新任务，查看商品", "不要继续", "继续查询所有地区", "do not retry"]) {
        const next = open(request(instruction, first))
        assert.equal(next.context.pendingTask?.goal, goal)
        assert.equal(next.pending?.goal, goal)
        assert.equal(open(request("重试", next.finish([blocked], undefined, "new"))).pending?.goal, instruction)
    }
    const privateTurn = open(request("敏感表达式", first)).finish([{ ...blocked, privateContext: true }])
    const next = open(request("继续", privateTurn))
    assert.equal(next.context.pendingTask, undefined)
    assert.ok(!JSON.stringify(next.context).includes("敏感表达式"))
})

test("a sealed retry supplies the original task to planning and execution, without replaying tool failures", async () => {
    for (const current of [undefined, draft]) {
        const input = { ...assistantInput({ instruction: "查看客户结构", current, datasourceIds: [id] }), conversationId }
        let ref: string | undefined
        let malformed = true
        const contexts: unknown[] = []
        const assistant = new WorkspaceAssistant(sources, () => ({
            async planEdit(ctx) {
                if (!malformed) contexts.push(ctx)
                return toolCall("plan_workspace", { actions: [{ kind: "other" }] })
            },
            async request(ctx) {
                if (malformed) return { kind: "wrong", payload: "private-provider-payload" }
                contexts.push(ctx)
                return { kind: "finish", blocks: [{ kind: "text", text: "可以选择要查看的表。" }] }
            },
        }))
        const options = { ...turnOptions, onDialogue(next?: string) { ref = next } }
        const [failure] = await assistant.turn(input, options)
        assert.ok(failure?.kind === "question" && failure.blocked === "missing_step" && ref)
        malformed = false
        await assistant.turn({ ...input, instruction: "重试", requestId: randomUUID(), dialogueRef: ref }, options)
        assert.equal(contexts.length, current ? 2 : 1)
        for (const ctx of contexts) {
            assert.partialDeepStrictEqual(ctx, { pendingTask: { goal: input.instruction, reason: failure.blocked } })
            assert.doesNotMatch(JSON.stringify(ctx), /private-provider-payload/)
        }
    }
})

test("a pending task cannot cross the checked target, document, revision, session, scope or conversation", async () => {
    const open = await fixture()
    const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 2, localRevision: 0, document: draft }
    const original = { ...request(goal), surface: "edit" as const, editor }
    const dialogueRef = open(original).finish([blocked])
    const next = { ...original, dialogueRef, instruction: "重试" }
    assert.equal(open(next).pending?.goal, goal)
    assert.equal(open(next, "other").context.pendingTask, undefined)
    for (const change of [{ targetComponentId: "list" }, { revision: 3 }, { document: { ...draft, title: "新标题" } }]) {
        assert.equal(open({ ...next, editor: { ...editor, ...change } }).context.pendingTask, undefined)
    }
    assert.equal(open({ ...next, conversationId: randomUUID() }).pending, undefined)
    const creation = open(request(goal)).finish([blocked])
    const restricted = open({ ...request("继续", creation), tableTarget: { sourceId: id, tableName: "a" } })
    assert.equal(restricted.context.pendingTask, undefined)
    const large = open(request("甲".repeat(8_000))).finish([blocked])
    assert.ok(large && large.length <= MAX_DIALOGUE_REF)
    assert.equal(open(request("重试", large)).pending?.goal, "甲".repeat(8_000))
})

test("blocked traces do not claim an answer or a user clarification and reject model-supplied blockers", t => {
    const reports: AssistantTrace[] = []
    const diagnostics = new TurnDiagnostics(undefined, report => reports.push(report))
    t.after(() => diagnostics.dispose())
    const input = request(goal)
    const traceId = randomUUID()
    const base = { requestId: input.requestId, traceId }
    for (const b of [blocked, { ...question, blocked: "turn_limit" as const }, question]) {
        const trace = diagnostics.track(input, traceId)
        const state = trace.complete(assistantResponseSchema.parse({ ...base, blocks: [b] }))
        assert.equal(state, b === question ? "question" : "blocked")
    }
    assert.deepEqual(reports.map(r => r.outcome), ["blocked", "blocked", "question"])
    assert.deepEqual(reports.slice(0, 2).map(r => r.events.at(-1)?.event), [
        { kind: "decision", reason: "repeat_read" }, { kind: "decision", reason: "turn_limit" },
    ])
    assert.ok(!JSON.stringify(reports).includes(goal))
    assert.equal(modelStepSchema.safeParse({ kind: "finish", blocks: [blocked] }).success, false)
    assert.equal(assistantResponseSchema.safeParse({ ...base, blocks: [blocked, { kind: "draft", mode: "create", document: draft }] }).success, false)
})
