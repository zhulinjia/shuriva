import type { AssistantReply } from "./use-assistant-turn"

// Only this text projection can move between the creation page and the editor.
// Never retain result rows, action payloads or interactive references here.
export type CreationExchange = { id: string; question: string; answer: string }
export type CreationAnswer = { reply: AssistantReply; history: readonly CreationExchange[] }

export function privateExchange(reply: AssistantReply) {
    return reply.blocks.some(block => block.kind === "sql" || block.kind === "draft"
        || (block.kind === "text" && (block.ruleProposal || block.privateContext))
        || (block.kind === "question" && block.privateContext))
}

export function recordExchange(history: readonly CreationExchange[], reply: AssistantReply): readonly CreationExchange[] {
    if (privateExchange(reply)) return history
    const parts = reply.blocks.flatMap(block => block.kind === "text" || block.kind === "question" ? [block.text] : [])
    const exchange = { id: reply.requestId, question: reply.instruction, answer: parts.join("\n\n") || "已查看数据源结构。" }
    return [...history.slice(-39), exchange]
}

// Continuation hints come exclusively from submitted user text. They are never
// reconstructed from the transcript or promoted to confirmed filter values.
export function userHint(previous: string | undefined, instruction: string) {
    if (!previous || previous === instruction) return instruction
    const combined = previous + "\n" + instruction
    return combined.length <= 8000 ? combined : instruction
}
