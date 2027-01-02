import { observeCanvas } from "./layout-observation"
import { useDraftLog } from "./draft-log"
import { MAX_ASSISTANT_INSTRUCTION } from "@shared/assistant-limits"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { createClientId } from "@/lib/client-id"
import { useLayoutEffect, useRef, useState } from "react"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"
import { appendEvent, confirmedSources, eventsAfterSubmit, failedThread, type AssistantReply, type AssistantThread, type ConversationEvent, type CreationExchange } from "./creation-history"
import { submitAssistantTurn } from "@/services/api/ai"
import { ApiError } from "@/services/api/http"

export type SubmittedTurn = Omit<AssistantTurn, "requestId" | "conversationId" | "dialogueRef">
export type { AssistantReply, AssistantThread } from "./creation-history"

export function instructionLimitIssue(value: string) {
    if (value.trim().length > MAX_ASSISTANT_INSTRUCTION) return `每次最多发送 ${MAX_ASSISTANT_INSTRUCTION} 个字符，请精简或分次发送。`
}

export function sameSourceSelection(current: readonly string[], confirmed: readonly string[]) {
    return current.length === confirmed.length && current.every(id => confirmed.includes(id))
}

export function useAssistantTurn(scope: string, initial?: AssistantThread) {
    const draft = useDraftLog()
    const [thread, setThread] = useState<AssistantThread | undefined>(() => initial &&
        { conversationId: initial.conversationId, dialogueRef: initial.dialogueRef, sourceIds: initial.sourceIds,
            sourceIssue: initial.sourceIssue, sealedTable: initial.sealedTable, events: initial.events, restoreHistory: initial.restoreHistory })
    const pending = useRef<AbortController | null>(null)
    const [state, setState] = useState<{ scope: string; requestId: string; failure?: ApiError } | null>(null)
    if (state && state.scope !== scope) setState(null)
    const failure = state?.scope === scope ? state.failure : undefined
    const processing = state?.scope === scope && !failure

    function recordEvent(event: ConversationEvent) {
        setThread(current => current && appendEvent(current, event))
    }

    function cancel() {
        if (pending.current) recordEvent("cancelled")
        pending.current?.abort()
        pending.current = null
        setState(null)
    }

    useLayoutEffect(() => () => {
        pending.current?.abort()
        pending.current = null
    }, [scope])

    async function submit(input: SubmittedTurn, onComplete: (reply: AssistantReply, proposal?: TransformProposal) => void,
        invalidate: (code?: string) => void, onFailure: (exchange: CreationExchange) => void, standaloneOnly = false) {
        if (pending.current) return
        const request = new AbortController()
        pending.current = request
        const requestId = createClientId()
        const conversationId = thread?.conversationId ?? createClientId()
        const sourceIds = [...new Set([...(thread?.sourceIds ?? []), ...input.datasourceIds])]
        if (!thread) setThread({ conversationId, sourceIds })
        setState({ scope, requestId })
        try {
            const { blocks, traceId, proposal, dialogueRef, feedback, activity, transcript } = await submitAssistantTurn({
                requestId, conversationId, dialogueRef: thread?.dialogueRef, events: thread?.events, restoreHistory: thread?.restoreHistory, ...input,
                canvas: input.consultation || standaloneOnly ? undefined : observeCanvas(input.editor),
            }, request.signal, draft.id)
            if (pending.current !== request) return
            if (input.consultation && (proposal || feedback?.dictionaryProposal || blocks.some(block => block.kind !== "text" && block.kind !== "question"))) {
                throw new ApiError(502, "当前仅可对话，未应用返回的操作。", "invalid_response")
            }
            if (standaloneOnly && (proposal || feedback?.dictionaryProposal || blocks.some(block => block.kind === "draft" && block.mode === "edit"))) {
                throw new ApiError(502, "本轮仅可独立查询，未应用返回的修改。如需修改工作台，请在「AI 数据源」中选齐绑定的数据源。", "invalid_response")
            }
            setState(null)
            const sealedTable = input.consultation ? thread?.sealedTable : input.tableTarget?.tableName ?? input.resumeTable
            const next = { conversationId, dialogueRef: dialogueRef ?? thread?.dialogueRef, sourceIds, sealedTable,
                restoreHistory: input.consultation ? thread?.restoreHistory : undefined,
                sourceIssue: input.consultation ? thread?.sourceIssue : undefined }
            setThread(current => ({ ...next, events: eventsAfterSubmit(current, thread) }))
            // Keep this fact when the editor separates the draft from its accompanying explanation.
            const delivered = !!proposal || !!feedback?.dictionaryProposal || blocks.some(b => b.kind === "draft" || b.kind === "sql")
            // A click may resubmit free text in the same scope, never an old choice, transient focus or proposal.
            const canReuseInstruction = !delivered && !standaloneOnly && !feedback?.partial &&
                !input.continuation && !input.focus && !input.consultation
            onComplete({ ...next, requestId, traceId, delivered, canReuseInstruction, activity, transcript, instruction: input.instruction, blocks, feedback }, proposal)
        } catch (error) {
            if (pending.current !== request || request.signal.aborted) return
            const issue = error instanceof ApiError && error.assistant?.requestId && error.assistant.requestId !== requestId
                ? new ApiError(502, "请求已变化，请重新提交。", "invalid_response")
                : error instanceof ApiError ? error : new ApiError(0, "暂时无法完成请求，请重试。")
            const failure = issue.assistant
            const matching = failure?.requestId === requestId ? failure : undefined
            const unavailable = failure?.code === "ai_dialogue_unavailable"
            setThread(current => current && failedThread({
                ...current, sourceIds,
                dialogueRef: unavailable ? undefined : current.dialogueRef,
                sealedTable: unavailable ? undefined : current.sealedTable,
                restoreHistory: unavailable ? undefined : current.restoreHistory,
            }, matching && !unavailable ? matching : failure && { code: failure.code, stage: failure.stage }, thread))
            if (unavailable || failure?.action === "refresh" || failure?.code === "workspace_revision_conflict") invalidate(failure?.code)
            if (matching?.activity?.length) onFailure({
                id: requestId, traceId: matching.traceId, activity: matching.activity, question: "", answer: matching.error,
            })
            setState({ scope, requestId, failure: issue })
        } finally {
            if (pending.current === request) pending.current = null
        }
    }

    const diagnostic = failure?.assistant
    return {
        processing, submit, cancel, thread, recordEvent,
        pendingRequestId: processing ? state.requestId : undefined,
        reset: () => setState(null),
        confirmSources() {
            setState(null)
            setThread(current => current && confirmedSources(current))
        },
        resetSource(selected: boolean) {
            cancel()
            setThread(current => current && resetThread(current, selected))
        },
        newConversation() { cancel(); draft.restart?.(); setThread(undefined) },
        action: failure?.assistant?.action,
        diagnostic,
        error: failure?.message ?? null,
    }
}

// The server decides whether the sealed dialogue still fits the new authorization scope.
export function resetThread(thread: AssistantThread, selected: boolean) {
    const next = selected ? confirmedSources(thread) : thread
    return {
        conversationId: thread.conversationId, sourceIds: thread.sourceIds, dialogueRef: thread.dialogueRef,
        events: next.events, sourceIssue: next.sourceIssue, restoreHistory: thread.dialogueRef ? true : thread.restoreHistory,
    }
}
