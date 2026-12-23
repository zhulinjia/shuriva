import { MAX_ASSISTANT_INSTRUCTION } from "@shared/assistant-limits"
import type { AssistantReply } from "./use-assistant-turn"
import type { AiMessage } from "./ai-sidebar"

// Only this text projection can move between the creation page and the editor.
// Never retain result rows, action payloads or interactive references here.
export type CreationExchange = { id: string; question: string; answer: string }
export type CreationAnswer = { reply: AssistantReply; history: readonly CreationExchange[]; previousInstruction?: string }

export function privateExchange(reply: AssistantReply) {
    return reply.blocks.some(block => block.kind === "sql" || block.kind === "draft"
        || (block.kind === "text" && (block.ruleProposal || block.privateContext))
        || (block.kind === "question" && block.privateContext))
}

export function recordExchange(history: readonly CreationExchange[], reply: AssistantReply): readonly CreationExchange[] {
    if (privateExchange(reply)) return history
    const parts = reply.blocks.flatMap(block => block.kind === "text" || block.kind === "question" ? [block.text] : [])
    const exchange = { id: reply.requestId, question: reply.instruction, answer: parts.join("\n\n") || "已查看数据源结构。" }
    return [...history, exchange]
}

// Only read-only prose survives leaving an editor. Interactive blocks are
// restored separately, after checking the source, model and revision.
export function editorHistory(history: readonly CreationExchange[], messages: readonly AiMessage[]) {
    const entries = [...history]
    let current: CreationExchange | undefined
    for (const message of messages) {
        if (message.role === "user") {
            current = message.run && !message.transient ? { id: message.run.requestId, question: message.text, answer: "" } : undefined
            if (current) entries.push(current)
        } else if (current) {
            const prose = "reply" in message ? message.reply.blocks.flatMap(b =>
                (b.kind === "text" || b.kind === "question") && !b.privateContext ? [b.text] : []) : [message.text]
            current.answer = [current.answer, ...prose].filter(Boolean).join("\n\n")
        }
    }
    return entries
}

// Continuation hints come exclusively from submitted user text. They are never
// reconstructed from the transcript or promoted to confirmed filter values.
export function userHint(previous: string | undefined, instruction: string) {
    if (!previous || previous === instruction) return instruction
    const combined = previous + "\n" + instruction
    if (combined.length <= MAX_ASSISTANT_INSTRUCTION) return combined
    // This short hint supplements the server's dialogue, never cut a statement in half.
    const first = previous.split("\n", 1)[0]
    return first && first.length + instruction.length < MAX_ASSISTANT_INSTRUCTION ? first + "\n" + instruction : instruction
}

export function taskHint(task: import("@shared/schemas/assistant-turn").AssistantContinuation | undefined, text: string) {
    let hint = task?.previousInstruction
    if (hint?.startsWith("display-rule:")) hint = undefined
    for (const line of [task?.goal, task?.clarification, text]) if (line) hint = userHint(hint, line)
    return hint ?? text
}
