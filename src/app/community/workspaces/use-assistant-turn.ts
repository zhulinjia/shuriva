import { useDraftLog } from "./draft-log"
import { MAX_ASSISTANT_INSTRUCTION } from "@shared/assistant-limits"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { createClientId } from "@/lib/client-id"
import { useLayoutEffect, useRef, useState } from "react"
import type { AssistantBlock, AssistantTurn } from "@shared/schemas/assistant-turn"
import { submitAssistantTurn } from "@/services/api/ai"
import { ApiError } from "@/services/api/http"

export type SubmittedTurn = Omit<AssistantTurn, "requestId" | "conversationId" | "dialogueRef">
export type AssistantThread = { conversationId: string; dialogueRef?: string; sourceIds: string[]; sealedTable?: string | true }
export type AssistantReply = AssistantThread & { receivedAt: number; requestId: string; traceId: string; instruction: string; blocks: AssistantBlock[] }

// A plain clarification carries no authority. When the short-lived question
// ticket ages out, the sealed dialogue still supplies the original question.
export function activeContinuation(input: SubmittedTurn["continuation"], reply?: AssistantReply) {
    if (!reply?.dialogueRef || !input?.choicesRef || input.objectRef || input.pageRef || !input.goal ||
        !reply.blocks.some(block => block.kind === "question" && !block.privateContext &&
            block.choicesRef === input.choicesRef && !block.options.some(option => option.ref)) ||
        Date.now() - reply.receivedAt < 14 * 60_000) return input
    const { choices: _choices, choicesRef: _choicesRef, ...goal } = input
    return goal
}

export function instructionLimitIssue(value: string) {
    if (value.trim().length > MAX_ASSISTANT_INSTRUCTION) return `每次最多发送 ${MAX_ASSISTANT_INSTRUCTION} 个字符，请精简或分次发送。`
}

export function sameSourceSelection(current: readonly string[], confirmed: readonly string[]) {
    return current.length === confirmed.length && current.every(id => confirmed.includes(id))
}

export function useAssistantTurn(scope: string, initial?: AssistantThread) {
    const draft = useDraftLog()
    const [thread, setThread] = useState<AssistantThread | undefined>(() => initial &&
        { conversationId: initial.conversationId, dialogueRef: initial.dialogueRef, sourceIds: initial.sourceIds, sealedTable: initial.sealedTable })
    const pending = useRef<AbortController | null>(null)
    const [state, setState] = useState<{ scope: string; requestId: string; failure?: ApiError } | null>(null)
    if (state && state.scope !== scope) setState(null)
    const failure = state?.scope === scope ? state.failure : undefined
    const processing = state?.scope === scope && !failure

    function cancel() {
        pending.current?.abort()
        pending.current = null
        setState(null)
    }

    useLayoutEffect(() => () => {
        pending.current?.abort()
        pending.current = null
    }, [scope])

    async function submit(input: SubmittedTurn, onComplete: (reply: AssistantReply, proposal?: TransformProposal) => void, invalidate: () => void) {
        if (pending.current) return
        const request = new AbortController()
        pending.current = request
        const requestId = createClientId()
        const conversationId = thread?.conversationId ?? createClientId()
        const sourceIds = [...new Set([...(thread?.sourceIds ?? []), ...input.datasourceIds])]
        if (!thread) setThread({ conversationId, sourceIds })
        setState({ scope, requestId })
        try {
            const { blocks, traceId, proposal, dialogueRef } = await submitAssistantTurn({
                requestId, conversationId, dialogueRef: thread?.dialogueRef, ...input,
            }, request.signal, draft.id)
            if (pending.current !== request) return
            setState(null)
            const sealedTable = input.tableTarget?.tableName ?? input.resumeTable
            setThread({ conversationId, dialogueRef, sourceIds, sealedTable })
            onComplete({ requestId, traceId, conversationId, dialogueRef, sourceIds, receivedAt: Date.now(), instruction: input.instruction, blocks }, proposal)
        } catch (error) {
            if (pending.current !== request || request.signal.aborted) return
            if (error instanceof ApiError && error.assistant?.action === "refresh") invalidate()
            setState({ scope, requestId, failure: error instanceof ApiError ? error : new ApiError(0, "暂时无法完成请求，请重试。") })
        } finally {
            if (pending.current === request) pending.current = null
        }
    }

    const diagnostic = failure?.assistant
    return {
        processing, submit, cancel, thread,
        pendingRequestId: processing ? state.requestId : undefined,
        reset: () => setState(null),
        resetSource(reason: "source" | "rule") {
            cancel()
            setThread(current => current && resetThread(current, reason))
        },
        newConversation() { cancel(); draft.restart?.(); setThread(undefined) },
        action: failure?.assistant?.action,
        diagnostic,
        error: failure?.message ?? null,
    }
}

// A confirmed rule invalidates selections and tool output. The server alone
// decides whether the sealed dialogue still fits the new authorization scope.
export function resetThread(thread: AssistantThread, reason: "source" | "rule") {
    return reason === "rule"
        ? { conversationId: thread.conversationId, sourceIds: thread.sourceIds, dialogueRef: thread.dialogueRef }
        : { conversationId: thread.conversationId, sourceIds: [] }
}
