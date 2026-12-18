import { useDraftLog } from "./draft-log"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { createClientId } from "@/lib/client-id"
import { useLayoutEffect, useRef, useState } from "react"
import type { AssistantBlock, AssistantTurn } from "@shared/schemas/assistant-turn"
import { submitAssistantTurn } from "@/services/api/ai"
import { ApiError } from "@/services/api/http"

export type SubmittedTurn = Omit<AssistantTurn, "requestId" | "conversationId">
export type AssistantReply = { conversationId?: string; requestId: string; traceId: string; instruction: string; blocks: AssistantBlock[] }

export function useAssistantTurn(scope: string, initialConversation?: string) {
    const draft = useDraftLog()
    const thread = useRef(initialConversation)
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
        const conversationId = thread.current ??= createClientId()
        setState({ scope, requestId })
        try {
            const { blocks, traceId, proposal } = await submitAssistantTurn({ requestId, conversationId, ...input }, request.signal, draft.id)
            if (pending.current !== request) return
            setState(null)
            onComplete({ requestId, traceId, conversationId, instruction: input.instruction, blocks }, proposal)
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
        processing, submit, cancel,
        pendingRequestId: processing ? state.requestId : undefined,
        reset: () => setState(null),
        newConversation: () => { draft.restart?.(); thread.current = undefined; setState(null) },
        action: failure?.assistant?.action,
        diagnostic,
        error: failure ? (diagnostic && failureHints[diagnostic.code]) || failure.message : null,
    }
}

const failureHints: Readonly<Record<string, string>> = {
    ai_invalid_workspace: "助手生成的查询或布局未通过校验，未应用修改。可以重试。",
    ai_invalid_reference: "未能核实本次结果，请重试。原有内容未更改。",
    ai_invalid_tool_call: "助手调用工具时出错，未完成本次请求。可以重试。",
}
