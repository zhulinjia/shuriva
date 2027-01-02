import type { AssistantBlock, AssistantError, AssistantResponse, AssistantTurn } from "@shared/schemas/assistant-turn"
import type { Selection } from "./assistant-controls.js"

export type AssistantThread = {
    conversationId: string; dialogueRef?: string; sourceIds: string[]; sealedTable?: string | true
    events?: AssistantTurn["events"]; eventVersion?: number; restoreHistory?: true
    sourceIssue?: "sources_restricted" | "sources_unavailable"
}
export type ConversationEvent = NonNullable<AssistantTurn["events"]>[number]
export function appendEvent(thread: AssistantThread, event: ConversationEvent): AssistantThread {
    return { ...thread, events: [...(thread.events ?? []), event].slice(-32), eventVersion: (thread.eventVersion ?? 0) + 1 }
}

// Use an in-memory sequence, since a full queue replaces old items without growing.
export function eventsAfterSubmit(current?: AssistantThread, submitted?: AssistantThread) {
    const added = (current?.eventVersion ?? 0) - (submitted?.eventVersion ?? 0)
    return added > 0 ? current?.events?.slice(-added) : undefined
}

// Keep a failed source selection separate from the transient alert. A text-only
// consultation cannot demonstrate that the source is available again.
export function failedThread(thread: AssistantThread, failure?: Pick<AssistantError, "stage" | "code" | "dialogueRef">,
    submitted?: AssistantThread): AssistantThread {
    let event: ConversationEvent = "failed"
    if (failure?.code === "ai_source_scope_changed") event = "scope_changed"
    else if (failure?.stage === "sources" && failure.code !== "workspace_revision_conflict" && failure.code !== "ai_dialogue_unavailable") {
        event = ["ai_sources_restricted", "ai_binding_unavailable", "forbidden"].includes(failure.code)
            ? "sources_restricted" : "sources_unavailable"
    }
    const sourceIssue = event === "sources_restricted" || event === "sources_unavailable" ? event : thread.sourceIssue
    return failure?.dialogueRef
        ? { ...thread, sourceIssue, dialogueRef: failure.dialogueRef, events: eventsAfterSubmit(thread, submitted) }
        : appendEvent({ ...thread, sourceIssue }, event)
}

export function reloadThread({ conversationId, dialogueRef, sourceIds, events, sourceIssue }: AssistantThread) {
    return { conversationId, dialogueRef, sourceIds, events, sourceIssue }
}

export function confirmedSources(thread: AssistantThread) {
    return appendEvent({ ...thread, sourceIssue: undefined }, "scope_changed")
}

export type AssistantReply = AssistantThread & {
    requestId: string; traceId: string; instruction: string
    canReuseInstruction?: boolean
    activity?: AssistantResponse["activity"]; transcript?: AssistantResponse["transcript"]
    blocks: AssistantBlock[]; feedback?: AssistantResponse["feedback"]; delivered: boolean
}
export type AiMessage = { role: "user" | "assistant"; text: string; transient?: boolean; initialPreview?: boolean; run?: { requestId: string; traceId?: string; activity?: AssistantResponse["activity"] } }
    | { role: "assistant"; reply: AssistantReply }

// Only safe text, identifiers and activity can move between creation and the editor.
// Never retain result rows, action payloads or interactive references here.
export type CreationExchange = NonNullable<AssistantResponse["transcript"]>[number] & { traceId?: string }
export type CreationAnswer = { reply: AssistantReply; history: readonly CreationExchange[]; selected?: Selection }
export const resumedMessage = "发送时将尝试恢复本页对话，并重新核对数据源权限。"
export function replyNote(block: Extract<AssistantBlock, { kind: "question" | "text" }>, delivered: boolean, activity?: AssistantResponse["activity"]) {
    const completed = activity?.filter(step => step.kind === "tool" || step.kind === "system")
    const verified = completed?.some(step => step.tool === "validate_query" && step.code === "ok")
    if (block.blocked) {
        if (block.systemFacts) return block.systemFacts + (block.modelText ? "\n模型说明" : "\n系统诊断")
        const source = block.modelText ? "模型说明" : "系统诊断"
        if (delivered) return "部分交付 · " + source
        const drafts = completed?.filter(step => step.tool === "propose_workspace")
        if (drafts?.length) {
            const result = drafts.some(step => step.code === "ok") ? "草稿通过校验" : "已尝试生成草稿"
            return "本轮未完成 · " + source + " · " + result + "，未交付或保存"
        }
        if (completed?.some(step => step.tool === "apply_field_dictionary" && step.code === "ok"))
            return "本轮未完成 · " + source + " · 字典草稿通过校验，未交付工作台"
        if (verified) return "本轮未完成 · " + source + " · 有语句通过预检，未执行语句或保存修改"
        return "本轮未完成 · " + source + (activity?.length ? " · 未交付草稿或查询方案" : "")
    }
    if (!block.modelText) return
    if (delivered) return "模型说明"
    if (completed?.some(step => step.tool === "inspect_field"))
        return "模型说明 · 已尝试核对字段取值，未保存修改"
    if (verified) return "模型说明 · 有语句通过预检，未执行语句或保存修改"
    return "模型说明 · 本轮没有执行查询或保存修改"
}

export function privateExchange(reply: AssistantReply) {
    return !!reply.feedback?.taskProgress?.privateContext || reply.blocks.some(block => block.kind === "sql" || block.kind === "draft"
        || ((block.kind === "text" || block.kind === "question") && block.privateContext))
}

function publicText(reply: AssistantReply) {
    const parts = reply.blocks.flatMap(block => {
        if ((block.kind !== "text" && block.kind !== "question") || block.privateContext) return []
        const note = replyNote(block, reply.delivered, reply.activity)
        return note ? [note, block.text] : [block.text]
    })
    return [...(reply.feedback?.notices ?? []), ...parts]
}

// Restoration can span a restricted consultation, then a return to the original scope.
// The server determines which earlier messages are safe. Locally visible turns may
// already exist with fuller text and diagnostics, including an unacknowledged failure.
export function restoredHistory(history: readonly CreationExchange[], transcript?: AssistantReply["transcript"]) {
    if (!transcript) return history
    const local = new Map(history.map(entry => [entry.id, entry]))
    const restored = transcript.map(entry => {
        const current = local.get(entry.id)
        local.delete(entry.id)
        return current ?? entry
    })
    return [...restored, ...local.values()]
}

export function recordExchange(history: readonly CreationExchange[], reply: AssistantReply): readonly CreationExchange[] {
    const hidden = privateExchange(reply)
    const parts = hidden ? ["本轮涉及私有内容，未保留提问和回复。"] : publicText(reply)
    const exchange = { id: reply.requestId, traceId: reply.traceId, activity: reply.activity,
        question: hidden ? "" : reply.instruction, answer: parts.join("\n\n") || "已返回可查看的结果。" }
    return [...restoredHistory(history, reply.transcript), exchange]
}

// Only read-only prose survives leaving an editor. Interactive blocks are
// restored separately, after checking the source, model and revision.
export function editorHistory(history: readonly CreationExchange[], messages: readonly AiMessage[]) {
    const entries = [...history]
    let current: CreationExchange | undefined
    for (const message of messages) {
        if (message.role === "user") {
            current = undefined
            if (!message.run) continue
            const { requestId: id, traceId, activity } = message.run
            if (message.transient) {
                if (activity?.length) entries.push({ id, traceId, activity, question: "", answer: "本轮涉及私有内容，未保留提问和回复。" })
                continue
            }
            current = { id, traceId, activity, question: message.text, answer: "" }
            entries.push(current)
        } else if (current) {
            const prose = "reply" in message ? publicText(message.reply) : [message.text]
            current.answer = [current.answer, ...prose].filter(Boolean).join("\n\n")
        }
    }
    return entries
}
