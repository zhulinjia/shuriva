import { queryOperation } from "../../shared/schemas/workspace-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { MAX_DIALOGUE_REF } from "../../shared/assistant-limits.js"
import { assistantResponseSchema, assistantTurnSchema, taskBlocker, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { modelStepSchema } from "../../server/ai/schemas/model-output.js"
import { TurnDiagnostics } from "../../server/ai/turn-diagnostics.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { fixturePrepareRead, fixtureSchema, assistantInput, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const request = (instruction: string, dialogueRef?: string) =>
    ({ ...assistantInput({ instruction, datasourceIds: [id] }), conversationId, dialogueRef })
const sources = {
    getPublic: () => ({ id, name: "测试", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({
        warnings: [],
        tables: ["a", "b"].map(name => ({ name, columns: [{ name: "c", type: "TEXT" }] })),
    }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const goal = "查看上周登记的客户"
const blocked: AssistantBlock = { kind: "text", text: "未获得新的可用信息。", refs: [], blocked: "repeat_read" }
const question: AssistantBlock = { kind: "question", text: "按哪个地区筛选？", options: [] }
const draft = workspaceDocumentSchema.parse({
    version: 2, title: "名单", queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "a", fields: ["c"], sql: "SELECT c FROM a" }],
    components: [{ id: "list", queryId: "q", type: "table", title: "客户" }],
})

async function fixture() {
    const refs = new DialogueReferences()
    const signal = new AbortController().signal
    const scope = await prepareSources(sources, new Set([id]), signal)
    const narrow = await prepareSources(sources, new Set([id]), signal, { sourceId: id, tableName: "a" })
    return (input: AssistantTurn, session = "session") => openDialogue(refs, session, input, input.tableTarget ? narrow : scope)
}

test("keep clarification, unrelated request, failure and return to the original topic in order", async () => {
    const open = await fixture()
    const first = open(request(goal)).finish([question])
    const second = open(request("华东", first))
    assert.equal(second.question, question.text)
    const next = open(request("再看商品", second.finish([blocked])))
    assert.equal(next.question, undefined)
    const back = open({ ...request("客户还是按名称排序", next.finish([question])), events: ["refresh"], restoreHistory: true })
    assert.deepEqual(back.messages.map(t => t.user), [goal, "华东", "再看商品"])
    assert.equal(back.messages[1]?.blocked, "repeat_read")
    assert.deepEqual(back.context.events, ["refresh"])
    assert.equal(back.transcript?.[0]?.answer, question.text)
    const completed = open(request("继续", back.finish([{ kind: "draft", mode: "create", document: draft }])))
    assert.ok(completed.messages.at(-1)?.draft)
    assert.equal(completed.messages[0]?.user, goal)
    assert.equal(completed.reviewEdit, undefined)
})

test("free text preserves two questions without a ticket or a mode switch", async () => {
    const observed: Record<string, unknown>[] = []
    let dialogueRef: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(context) {
            observed.push(context as Record<string, unknown>)
            return toolCall("plan_workspace", { actions: [{ kind: "clarify", question: observed.length === 1 ? "A 用哪个字段？" : "B 选哪个字段？" }] })
        },
        async request() { throw new Error("Unexpected execution step") },
    }))
    for (const instruction of ["任务 A", "任务 B", "字段 c"]) {
        const input = { ...assistantInput({ instruction, current: draft, datasourceIds: [id] }), conversationId, dialogueRef }
        for (const taskAction of ["new", "resume", "supplement"]) {
            assert.equal(assistantTurnSchema.safeParse({ ...input, taskAction }).success, false)
        }
        await assistant.turn(input, { ...turnOptions, onDialogue(value) { dialogueRef = value } })
    }
    assert.partialDeepStrictEqual(observed.at(-1), { question: "B 选哪个字段？",
        dialogue: [{ user: "任务 A", assistant: "A 用哪个字段？" }, { user: "任务 B", assistant: "B 选哪个字段？" }] })
    assert.ok(!("pendingTask" in observed[2]!))
})

test("only explicit choice indexes can accompany signed choices, never a client-composed task", () => {
    const choices = { choices: [{ label: "确认" }], choicesRef: "sealed" }
    const valid = (continuation: unknown) => assistantTurnSchema.safeParse({ ...request("确认"), continuation }).success
    assert.ok(valid({ ...choices, optionIndex: 0 }))
    for (const invalid of [choices, { optionIndex: 0 }, { ...choices, optionIndex: 1 }, { ...choices, goal },
        { ...choices, clarification: "A" }, { previousInstruction: "B" }]) assert.equal(valid(invalid), false)
})

test("a conversation reports saved only for a matching server-loaded document", async () => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const prior = openDialogue(refs, "session", request(goal), scope).finish([{ kind: "draft", mode: "create", document: draft }])
    const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 1, localRevision: 0, document: draft }
    const current = { ...request("继续", prior), surface: "edit" as const, editor }
    for (const saved of [undefined, { ...draft, title: "不同的草稿" }, draft]) {
        const context = openDialogue(refs, "session", current, scope, undefined, saved).context
        assert.equal(context.dialogue?.[0]?.saved, saved === draft ? true : undefined)
        assert.doesNotMatch(JSON.stringify(context), /proposalDigest|SELECT c/)
    }
})

test("creation, editing, independent SQL and a different target share only authorized history", async () => {
    let dialogueRef: string | undefined
    const prompts: Record<string, unknown>[] = []
    let step = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async planEdit(context) {
            prompts.push(context as Record<string, unknown>)
            if (step === 3) return toolCall("plan_workspace", { actions: [{ kind: "other" }] })
            return toolCall("plan_workspace", { actions: [{ kind: "rename", targetId: "list", title: "已更名" }] })
        },
        async request(raw) {
            const context = raw as { results: unknown[] }
            if (!context.results.length) return toolCall("describe_dataset", { sourceId: id, tableName: step === 1 ? "a" : "b" })
            if (step === 1) return toolCall("propose_workspace", { mode: "create", presentation: "live", candidate: {
                ...draft, queries: [{ id: "q", datasourceId: id, sql: "SELECT c FROM a" }],
            } })
            return toolCall("propose_sql", { sourceId: id, destination: "query", sql: "SELECT c FROM b" })
        },
    }))
    const run = (instruction: string, current?: typeof draft, focus?: AssistantTurn["focus"]) => {
        step++
        return assistant.turn(assistantTurnSchema.parse({
            ...assistantInput({ instruction, current, datasourceIds: [id] }), conversationId, dialogueRef, focus,
        }), { ...turnOptions, onDialogue(value) { dialogueRef = value } })
    }
    const [created] = await run("创建客户名单", undefined, { sourceId: id, tableName: "a" })
    assert.ok(created?.kind === "draft")
    const [edited] = await run("改名", created.document, { componentId: "list" })
    assert.ok(edited?.kind === "draft")
    assert.equal(edited.document.components[0]?.title, "已更名")
    const [independent] = await run("单独查另一张表", edited.document, { sourceId: id, tableName: "b" })
    assert.ok(independent?.kind === "sql")
    assert.equal(independent.sql, "SELECT c FROM b")
    await run("回到工作台", edited.document, { componentId: "list" })
    const last = prompts.at(-1)!
    assert.deepEqual(last.attention, { componentId: "list" })
    assert.partialDeepStrictEqual(last.dialogue, [
        { user: "创建客户名单" }, { user: "改名" },
        { user: "单独查另一张表", focus: { sourceId: id, tableName: "b" }, query: { datasourceId: id, sql: "SELECT c FROM b" } },
    ])
    assert.doesNotMatch(JSON.stringify(last.dialogue), /choicesRef|objectRef|proposalDigest/)
})

test("focus is checked against the authorized projection both when recording and replaying it", async () => {
    const marker = "hidden-sibling-marker"
    const full = workspaceDocumentSchema.parse({ ...draft, components: [...draft.components, { ...draft.components[0], id: marker }] })
    const editor = { kind: "newDraft" as const, document: full, localRevision: 0 }
    const input = { ...request("调整组件"), surface: "edit" as const, editor, focus: { componentId: marker } }
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const first = openDialogue(refs, "session", input, scope, null, undefined, full)
    assert.deepEqual(first.attention, { componentId: marker })
    const dialogueRef = first.finish([question])
    const scoped = { ...input, dialogueRef }
    const restricted = openDialogue(refs, "session", scoped, scope, undefined, undefined, draft)
    assert.equal(restricted.attention, undefined)
    assert.ok(restricted.context.dialogue?.length)
    assert.doesNotMatch(JSON.stringify(restricted.context), /hidden-sibling-marker/)
    const standalone = openDialogue(refs, "session", scoped, scope, null)
    assert.equal(standalone.attention, undefined)
    assert.equal(standalone.context.dialogue, undefined)
    const next = openDialogue(refs, "session", request("接着查", standalone.finish([question])), scope)
    assert.doesNotMatch(JSON.stringify(next.context), /hidden-sibling-marker/)
})

test("a partial source selection can query separately without exposing or editing the workspace", async () => {
    const other = randomUUID()
    const current = workspaceDocumentSchema.parse({
        ...draft,
        queries: [...draft.queries, { ...draft.queries[0], id: "hidden-query", datasourceId: other }],
        components: [...draft.components, { ...draft.components[0], id: "hidden-component", queryId: "hidden-query", title: "hidden-title" }],
    })
    const contexts: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            contexts.push(context)
            if (!(context as { results: unknown[] }).results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "b" })
            return toolCall("propose_sql", { sourceId: id, destination: "query", sql: "SELECT c FROM b" })
        },
    }))
    const input = assistantInput({ instruction: "单独查另一张表", current, datasourceIds: [id] })
    const [result] = await assistant.turn({ ...input, conversationId, focus: { componentId: "hidden-component" } }, turnOptions)
    assert.ok(result?.kind === "sql" && result.sql === "SELECT c FROM b")
    for (const context of contexts) {
        assert.partialDeepStrictEqual(context, { standaloneOnly: true, current: false })
        assert.doesNotMatch(JSON.stringify(context), /hidden-component|hidden-query|hidden-title|名单|客户/)
        assert.ok(!JSON.stringify(context).includes(other))
    }
    const requests = contexts.length
    await assert.rejects(assistant.turn(assistantInput({
        instruction: "修改这个组件", current, datasourceIds: [id], targetComponentId: "hidden-component",
    }), turnOptions), { reason: "ai_source_scope_changed" })
    assert.equal(contexts.length, requests)
})

test("omitting an API action's source locks a mixed editor to independent queries before any model request", async () => {
    const other = randomUUID()
    const current = workspaceDocumentSchema.parse({ ...draft, title: "hidden-title",
        apiActions: [{ id: "hidden_action", datasourceId: other, operationId: "privateOperation", revision: "a".repeat(64) }],
    })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { tools }) {
            assert.partialDeepStrictEqual(context, { standaloneOnly: true, current: false })
            assert.equal(tools.propose_workspace, undefined)
            assert.equal(tools.describe_workspace, undefined)
            assert.doesNotMatch(JSON.stringify(context), /hidden-title|privateOperation|hidden_action/)
            assert.ok(!JSON.stringify(context).includes(other))
            return toolCall("propose_workspace", { mode: "replace", candidate: draft })
        },
    }))
    const result = await assistant.turn(assistantInput({ instruction: "改工作台", datasourceIds: [id], current }), turnOptions)
    assert.ok(taskBlocker(result))
    assert.ok(result.every(block => block.kind !== "draft"))
})

test("a sibling using the same table cannot inherit component replies or choice tickets", async () => {
    const current = workspaceDocumentSchema.parse({
        ...draft, components: [...draft.components, { ...draft.components[0], id: "sibling" }],
    })
    let dialogueRef: string | undefined
    let second = false
    const marker = "private-sibling-title"
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            if (second) {
                assert.doesNotMatch(JSON.stringify(context), /private-sibling-title/)
                return { kind: "finish", blocks: [{ kind: "text", text: "第二个组件", refs: [] }] }
            }
            return { kind: "finish", blocks: [{ kind: "question", text: marker, options: [{ label: marker }] }] }
        },
    }))
    const task = (targetComponentId: string) => ({
        ...assistantInput({ current, targetComponentId, datasourceIds: [id], instruction: "看看这个组件" }), conversationId, dialogueRef,
    })
    const [first] = await assistant.turn(task("sibling"), { ...turnOptions, onDialogue(value) { dialogueRef = value } })
    assert.ok(first?.kind === "question" && first.choicesRef && dialogueRef)
    second = true
    const next = task("list")
    await assert.rejects(assistant.turn({ ...next, continuation: { choicesRef: first.choicesRef, choices: first.options, optionIndex: 0 } },
        turnOptions), { reason: "ai_source_scope_changed" })
    const [answer] = await assistant.turn(next, turnOptions)
    assert.ok(answer?.kind === "text" && answer.text === "第二个组件")
})

test("a draft can carry one follow-up question without allowing duplicate deliveries", () => {
    const trace = { requestId: randomUUID(), traceId: randomUUID() }
    const candidate = { kind: "draft", mode: "create", document: draft }
    assert.ok(assistantResponseSchema.safeParse({ ...trace, blocks: [candidate, question] }).success)
    for (const extra of [candidate, question]) {
        assert.equal(assistantResponseSchema.safeParse({ ...trace, blocks: [candidate, question, extra] }).success, false)
    }
})

test("an unrelated task never acquires the interrupted task's constraints", async () => {
    const open = await fixture()
    const first = open(request(goal)).finish([blocked])
    for (const instruction of ["新任务，查看商品", "不要继续", "继续查询所有地区", "do not retry"]) {
        const next = open(request(instruction, first))
        assert.equal(next.messages[0]?.user, goal)
        const later = open(request("重试", next.finish([blocked])))
        assert.deepEqual(later.messages.map(t => t.user), [goal, instruction])
    }
    const privateTurn = open(request("敏感表达式", first)).finish([{ ...blocked, privateContext: true }])
    const next = open(request("继续", privateTurn))
    assert.equal(next.messages[0]?.user, goal)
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
        assert.ok(failure?.kind === "question" && failure.blocked === "no_progress" && ref)
        malformed = false
        await assistant.turn({ ...input, instruction: "重试", requestId: randomUUID(), dialogueRef: ref }, options)
        assert.equal(contexts.length, current ? 2 : 1)
        for (const ctx of contexts) {
            assert.partialDeepStrictEqual(ctx, { dialogue: [{ user: input.instruction, blocked: failure.blocked }] })
            assert.doesNotMatch(JSON.stringify(ctx), /private-provider-payload/)
        }
    }
})

test("safe context persists across revisions, isolated by session, target, scope and conversation", async () => {
    const open = await fixture()
    const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 2, localRevision: 0, document: draft }
    const original = { ...request(goal), surface: "edit" as const, editor }
    const dialogueRef = open(original).finish([blocked])
    const next = { ...original, dialogueRef, instruction: "重试" }
    assert.equal(open(next).messages[0]?.user, goal)
    assert.equal(open(next, "other").context.dialogue, undefined)
    for (const change of [{ revision: 3 }, { document: { ...draft, title: "新标题" } }]) {
        assert.equal(open({ ...next, editor: { ...editor, ...change } }).messages[0]?.user, goal)
    }
    assert.equal(open({ ...next, editor: { ...editor, targetComponentId: "list" } }).context.dialogue, undefined)
    assert.equal(open({ ...next, conversationId: randomUUID() }).context.dialogue, undefined)
    const creation = open(request(goal)).finish([blocked])
    const restricted = open({ ...request("继续", creation), tableTarget: { sourceId: id, tableName: "a" } })
    assert.equal(restricted.context.dialogue, undefined)
    const large = open(request("甲".repeat(8_000))).finish([blocked])
    assert.ok(large && large.length <= MAX_DIALOGUE_REF)
    assert.equal(open(request("重试", large)).messages[0]?.user, "甲".repeat(8_000))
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
