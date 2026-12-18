import { useLayoutEffect, useRef, useState } from "react"
import {
    toolApprovalAcceptsText,
    useAuiState,
    type ToolApprovalAnswer,
    type ToolApprovalOption,
    type ToolCallMessagePart,
    type ToolCallMessagePartProps,
} from "@assistant-ui/react"

export type ApprovalRequest = Partial<Pick<ToolCallMessagePartProps, "addResult" | "resume" | "respondToApproval" | "status">> & {
    interrupt?: ToolCallMessagePart["interrupt"]
    approval?: ToolCallMessagePart["approval"]
}

const APPROVED_RESULT = "Approved by user"
const DENIED_RESULT = "User denied tool execution"

const APPROVAL_OPTION_DEFAULT_LABELS: Record<string, string> = {
    "allow-once": "Allow",
    "allow-always": "Always allow",
    "reject-once": "Deny",
    "reject-always": "Always deny",
}

export const isKnownKind = (kind: string) => Object.hasOwn(APPROVAL_OPTION_DEFAULT_LABELS, kind)

export const isAllowKind = (kind: string) => kind === "allow-once" || kind === "allow-always"

export const approvalOptionLabel = (option: ToolApprovalOption) =>
    option.label ?? (isKnownKind(option.kind) ? APPROVAL_OPTION_DEFAULT_LABELS[option.kind] : undefined) ?? option.id

/**
 * A request that declares how it wants to be presented is asking a question,
 * not gating an action, so a refusal is not one of the answers it accepts
 * unless the request declares itself dismissible.
 */
export const isQuestion = (approval: ToolCallMessagePart["approval"]) =>
    approval?.display === "select" || approval?.display === "text" || approval?.display === "questions"

export const isSettled = (approval: ToolCallMessagePart["approval"]) =>
    approval != null && (approval.approved !== undefined || approval.resolution !== undefined)

function useApprovalAttempt(status: ApprovalRequest["status"], focusPendingGroup: () => void) {
    const [submitted, setSubmitted] = useState(false)
    const voiceActive = useAuiState((s) => s.thread.voice !== undefined)
    const locked = submitted || voiceActive
    const [confirmingId, setConfirmingId] = useState<string | null>(null)
    const [answer, setAnswer] = useState("")
    const [error, setError] = useState<string | null>(null)
    const isRequiresAction = status?.type === "requires-action"
    const [prevRequiresAction, setPrevRequiresAction] = useState(isRequiresAction)
    const [attempt, setAttempt] = useState(0)
    const attemptRef = useRef(attempt)
    useLayoutEffect(() => {
        attemptRef.current = attempt
    }, [attempt])
    if (isRequiresAction !== prevRequiresAction) {
        setPrevRequiresAction(isRequiresAction)
        if (isRequiresAction) {
            setSubmitted(false)
            setConfirmingId(null)
            setAnswer("")
            setError(null)
            setAttempt(attempt + 1)
        }
    }

    async function submit(send: () => Promise<void> | void) {
        focusPendingGroup()
        setSubmitted(true)
        setConfirmingId(null)
        setError(null)
        try {
            await send()
        } catch (sendError) {
            // Reopen only the request whose response failed.
            if (attemptRef.current !== attempt) return
            setSubmitted(false)
            setError(sendError instanceof Error ? sendError.message : String(sendError))
        }
    }

    return { submitted, locked, error, confirmingId, setConfirmingId, answer, setAnswer, submit }
}

function approvalResponses(
    { approval, status, addResult, resume, interrupt, respondToApproval }: ApprovalRequest,
    { locked, answer, submit }: ReturnType<typeof useApprovalAttempt>,
) {
    const respond = (approved: boolean) => {
        if (locked) return
        if (approval != null && approval.approved === undefined && respondToApproval) {
            void submit(() => respondToApproval({ approved, ...typedNote() }))
        } else if (interrupt) {
            void submit(() => resume?.({ approved }))
        } else if (status?.type === "requires-action" && status.reason === "interrupt") {
            return
        } else {
            void submit(() => addResult?.(approved ? APPROVED_RESULT : DENIED_RESULT))
        }
    }

    const respondWithOption = (option: ToolApprovalOption) => {
        if (locked) return
        // A custom kind has no decision class for the runtime to derive, and
        // responding without one throws; picking a declared option is an answer,
        // so it resolves as approved.
        void submit(() =>
            respondToApproval?.(
                isKnownKind(option.kind)
                    ? { optionId: option.id, ...typedNote() }
                    : { optionId: option.id, approved: true, ...typedNote() },
            ),
        )
    }

    const typedNote = () => (answer.trim() ? { text: answer } : {})

    // The kit does not validate an answer the request never constrained: a host
    // that cannot record an empty one rejects it, which reopens the controls.
    const submitAnswer = () => {
        if (locked) return
        void submit(() => respondToApproval?.({ text: answer }))
    }

    // A dismissal is no answer at all, so a typed draft does not travel with it.
    const dismiss = () => {
        if (locked) return
        void submit(() => respondToApproval?.({ approved: false }))
    }

    function sendAnswers(answers: Record<string, ToolApprovalAnswer>) {
        if (locked || !respondToApproval) return
        void submit(() => respondToApproval({ answers }))
    }

    return { respond, respondWithOption, sendAnswers, submitAnswer, dismiss }
}

export function useToolApproval(
    request: ApprovalRequest,
    focusPendingGroup: () => void,
) {
    const { approval, status, respondToApproval } = request
    const attempt = useApprovalAttempt(status, focusPendingGroup)
    const { submitted, locked, error, confirmingId, setConfirmingId, answer, setAnswer } = attempt
    const { respond, respondWithOption, sendAnswers, submitAnswer, dismiss } = approvalResponses(request, attempt)
    const canAnswer = useAuiState((s) => s.thread.capabilities.answerToolCall)
    const hidePendingApproval =
        approval != null &&
        !isSettled(approval) &&
        status !== undefined &&
        status.type !== "requires-action" &&
        !(submitted && status.type === "running")
    // A declared option list is a host constraint: the kit never adds an
    // approval path beyond it, and preserves a refusal path only where the
    // request is an action the user may refuse.
    const declaredOptions = respondToApproval ? approval?.options : undefined
    const acceptsText = approval != null && respondToApproval != null && toolApprovalAcceptsText(approval)

    const handleOption = (option: ToolApprovalOption) => {
        if (option.confirm) {
            focusPendingGroup()
            setConfirmingId(option.id)
        } else {
            respondWithOption(option)
        }
    }

    const confirming = confirmingId != null ? declaredOptions?.find((o) => o.id === confirmingId) : undefined

    const question = isQuestion(approval)
    const dismissible = question && respondToApproval != null && approval?.dismissible === true

    function back() {
        focusPendingGroup()
        setConfirmingId(null)
    }

    return {
        hidePendingApproval,
        canAnswer,
        error,
        confirming,
        back,
        respondWithOption,
        sendAnswers,
        controls: {
            declaredOptions,
            acceptsText,
            question,
            dismissible,
            locked,
            answer,
            setAnswer,
            submitAnswer,
            respond,
            handleOption,
            dismiss,
        },
    }
}
