import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantTurnSchema, type AssistantActivity, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { conversationTools } from "../../server/ai/tools/conversation.js"
import { aiFailure } from "../../server/ai/failure.js"
import { fixtureSchema, assistantInput, toolCall, turnOptions, fixturePrepareRead } from "../fixtures/assistant-input.js"

const id = randomUUID()
const conversationId = randomUUID()
const sources = {
    getPublic: () => ({ id, name: "销售", engine: "sqlite" as const }),
    describe: async () => fixtureSchema({ warnings: [], tables: [
        { name: "orders", columns: [{ name: "code", type: "TEXT" }] },
    ] }),
    isScopeCurrent: () => true,
    prepareRead: fixturePrepareRead,
}
const input = (instruction: string, dialogueRef?: string) => ({
    ...assistantInput({ instruction, datasourceIds: [id] }), conversationId, dialogueRef,
})
const finish = (text: string) => ({ kind: "finish", blocks: [{ kind: "text", text, refs: [] }] })
const read = { sources: [], getDataset: () => undefined }

test("the history tools paginate inside a single long turn without dropping text or exposing private details", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const answer = "充值\n😀".repeat(1400)
    const ref = openDialogue(refs, "session", input("请分析长表"), scope).finish(
        Array.from({ length: 4 }, () => ({ kind: "text" as const, text: answer, refs: [] })))
    const tools = conversationTools(openDialogue(refs, "session", input("继续", ref), scope), 4096)
    const lookup = tools.find(t => t.name === "read_conversation")!
    let offset: number | undefined = 0
    let contents = ""
    while (offset !== undefined) {
        const page = lookup.execute({ cursor: 0, offset }, read)
        assert.ok(page.ok && Buffer.byteLength(JSON.stringify(page)) <= 4096)
        const { items, nextOffset, nextCursor } = page.data as { items: { fragment: string }[]; nextOffset?: number; nextCursor?: number }
        contents += items[0]!.fragment
        if (nextOffset !== undefined) assert.ok(nextOffset > offset && nextCursor === 0)
        offset = nextOffset
    }
    assert.equal(JSON.parse(contents).assistant, Array(4).fill(answer).join("\n"))
})

test("a private default added during partial access redacts the prompt, all four tools and the restored transcript permanently", async () => {
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    const refs = new DialogueReferences()
    const marker = "hidden-value"
    const draft = workspaceDocumentSchema.parse({ version: 2, title: "订单",
        queries: [{ operation: queryOperation, id: "q", datasourceId: id, table: "orders", fields: ["code"], sql: "SELECT code FROM orders" }],
        components: [{ id: "t", type: "table", queryId: "q", title: "单据", columns: [{ field: "code", dictionary: [{ value: marker, label: "隐藏" }] }] }],
    })
    const open = (ref?: string, redact = false) => openDialogue(refs, "session", {
        ...input(marker, ref), restoreHistory: true, surface: "edit", events: ["undo"],
        editor: redact ? { kind: "newDraft", document: draft, localRevision: 0 } : undefined,
    }, scope, undefined, undefined, undefined, true)
    const first = open().finish([{ kind: "text", text: marker, refs: [], blocked: "validation" }])
    const edited = open(first, true)
    for (const view of [edited, open(edited.finish([]))]) {
        assert.doesNotMatch(JSON.stringify([view.context, view.transcript]), /hidden-value/)
        const tools = conversationTools(view, 8_192)
        assert.equal(tools.length, 4)
        for (const tool of tools) assert.doesNotMatch(JSON.stringify(tool.execute({}, read)), /hidden-value/)
    }
})

test("disabled tools allow a discussion of the failure, and the original scope restores the authorized dialogue", async () => {
    const prompts: string[] = []
    let dialogueRef: string | undefined
    let transcript: AssistantResponse["transcript"]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { tools }) {
            prompts.push(JSON.stringify(context))
            if (prompts.length === 1) return finish("模型声称已保存")
            if (prompts.length === 2) {
                assert.deepEqual(Object.keys(tools), [])
                assert.doesNotMatch(prompts[1]!, /销售|订单口径|已保存/)
                return finish("核对来源后可继续")
            }
            assert.match(prompts[2]!, /订单口径/)
            assert.match(prompts[2]!, /按付款日/)
            return finish("收到")
        },
    }))
    const options = { ...turnOptions, onDialogue(value?: string) { dialogueRef = value },
        onTranscript(value: AssistantResponse["transcript"]) { transcript = value } }
    await assistant.turn(input("订单口径"), options)
    await assistant.turn({ ...input("按付款日", dialogueRef), events: ["sources_restricted"], consultation: true }, options)
    await assistant.turn({ ...input("可以了", dialogueRef), restoreHistory: true }, options)
    assert.match(transcript?.[0]?.answer ?? "", /AI 的说明/)
    assert.doesNotMatch(transcript?.[0]?.answer ?? "", /已核实保存/)
    assert.equal(transcript?.[1]?.question, "按付款日")
})

test("technical failure retains a controlled trace and conversation, never granting confirmation or echoing a provider error", async () => {
    let dialogueRef: string | undefined
    let activity: AssistantActivity[] = []
    let index = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(ctx) {
            if (++index === 1) return toolCall("list_datasets", {})
            if (index === 2) throw aiFailure("ai_timeout")
            if (index === 3) return toolCall("get_previous_attempts", {})
            assert.match(JSON.stringify(ctx), /timeout/)
            assert.doesNotMatch(JSON.stringify(ctx), /choicesRef|dialogueRef/)
            return finish("读取超时")
        },
    }))
    await assert.rejects(assistant.turn(input("找订单"), {
        ...turnOptions, onDialogue(ref) { dialogueRef = ref }, onActivity(items) { activity = items },
    }), { reason: "ai_timeout" })
    assert.ok(dialogueRef && activity.some(e => e.kind === "tool" && e.tool === "list_datasets"))
    await assistant.turn(input("为什么", dialogueRef), turnOptions)
    assert.equal(index, 4)
})

test("a signed option cannot be moved to another conversation or sent with a free-text message", async () => {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request() { return { kind: "finish", blocks: [{ kind: "question", text: "选哪个？", options: [{ label: "原选择" }] }] } },
    }))
    const [block] = await assistant.turn(input("查看"), turnOptions)
    assert.ok(block?.kind === "question" && block.choicesRef)
    const next = { ...input("选择"), continuation: { choices: block.options, choicesRef: block.choicesRef } }
    assert.equal(assistantTurnSchema.safeParse(next).success, false)
    await assert.rejects(assistant.turn({ ...next, conversationId: randomUUID(), continuation: { ...next.continuation, optionIndex: 0 } },
        turnOptions), { reason: "ai_source_scope_changed" })
})
