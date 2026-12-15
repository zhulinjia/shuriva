"use client"

import { forwardRef, useCallback, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from "react"
import { CheckIcon, CircleMinusIcon, XCircleIcon } from "lucide-react"
import type { ToolApprovalAnswer, ToolApprovalOption, ToolApprovalQuestion, ToolCallMessagePart } from "@assistant-ui/react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { offersInterruptAction } from "./tool-fallback-helpers"
import {
    approvalOptionLabel,
    isAllowKind,
    isKnownKind,
    isQuestion,
    isSettled,
    useToolApproval,
    type ApprovalRequest,
} from "./use-tool-approval"

const pressable = "active:scale-[0.98]"

type ToolFallbackApprovalProps = React.ComponentPropsWithoutRef<"div"> & ApprovalRequest
type ApprovalControls = ReturnType<typeof useToolApproval>["controls"]

export const ToolFallbackApproval = forwardRef<HTMLDivElement, ToolFallbackApprovalProps>(function ToolFallbackApproval(props, ref) {
    const carryFocusRef = useRef(false)
    return <ToolFallbackApprovalImpl key={props.approval?.id} carryFocusRef={carryFocusRef} forwardedRef={ref} {...props} />
})

function useApprovalFocus(
    approvalId: string | undefined,
    forwardedRef: React.ForwardedRef<HTMLDivElement>,
    carryFocusRef: React.MutableRefObject<boolean>,
) {
    const pendingGroupRef = useRef<HTMLDivElement | null>(null)
    const receiptRef = useRef<HTMLDivElement | null>(null)
    const focusReceiptRef = useRef<string | null | undefined>(null)
    // The pending group may become a receipt before this approval is replaced.
    const rememberFocus = useEffectEvent(() => {
        const element = pendingGroupRef.current ?? receiptRef.current
        carryFocusRef.current = element?.contains(element.ownerDocument.activeElement) ?? false
    })
    useLayoutEffect(() => {
        if (carryFocusRef.current) {
            carryFocusRef.current = false
            pendingGroupRef.current?.focus({ preventScroll: true })
        }
        return () => rememberFocus()
    }, [carryFocusRef])
    useImperativeHandle<HTMLDivElement | null, HTMLDivElement | null>(forwardedRef, () => pendingGroupRef.current ?? receiptRef.current)
    const setPendingGroup = useCallback(
        (element: HTMLDivElement | null) => {
            const group = pendingGroupRef.current
            focusReceiptRef.current = !element && group?.contains(group.ownerDocument.activeElement) ? approvalId : null
            pendingGroupRef.current = element
        },
        [approvalId],
    )
    const focusPendingGroup = () => {
        const group = pendingGroupRef.current
        if (group?.contains(group.ownerDocument.activeElement)) {
            group.focus({ preventScroll: true })
        }
    }
    return { receiptRef, focusReceiptRef, setPendingGroup, focusPendingGroup }
}

function ToolFallbackApprovalImpl({
    className,
    forwardedRef,
    carryFocusRef,
    addResult,
    resume,
    interrupt,
    approval,
    respondToApproval,
    status,
    ...props
}: Omit<ToolFallbackApprovalProps, "ref"> & {
    forwardedRef: React.ForwardedRef<HTMLDivElement>
    carryFocusRef: React.MutableRefObject<boolean>
}) {
    const { receiptRef, focusReceiptRef, setPendingGroup, focusPendingGroup } = useApprovalFocus(approval?.id, forwardedRef, carryFocusRef)
    const { canAnswer, hidePendingApproval, confirming, controls, error, back, respondWithOption, sendAnswers } = useToolApproval(
        { approval, status, addResult, resume, interrupt, respondToApproval },
        focusPendingGroup,
    )

    useLayoutEffect(() => {
        if (hidePendingApproval) focusReceiptRef.current = null
    }, [hidePendingApproval, focusReceiptRef])
    if (approval != null && isSettled(approval))
        return (
            <ToolFallbackApprovalReceipt
                approval={approval}
                receiptRef={receiptRef}
                focusReceiptRef={focusReceiptRef}
                className={className}
                {...props}
            />
        )

    if (hidePendingApproval || !offersInterruptAction(status, approval, interrupt)) return null

    const promptText = approval?.prompt ? (
        <p className="aui-tool-fallback-approval-prompt text-foreground whitespace-pre-line">{approval.prompt}</p>
    ) : null
    if (!canAnswer && !promptText) return null

    const hasQuestions = canAnswer && approval?.display === "questions" && respondToApproval != null
    const confirmation = canAnswer && !hasQuestions ? confirming : undefined
    const rootClass = confirmation
        ? "aui-tool-fallback-approval-confirm flex flex-col gap-2 pt-1"
        : hasQuestions
          ? "aui-tool-fallback-approval flex flex-col gap-3 pt-1"
          : "aui-tool-fallback-approval flex flex-col gap-2 pt-1"

    return (
        <div
            data-slot={confirmation ? "tool-fallback-approval-confirm" : "tool-fallback-approval"}
            tabIndex={-1}
            className={cn(rootClass, className)}
            {...props}
            ref={setPendingGroup}
        >
            {confirmation ? (
                <ApprovalConfirmation
                    confirming={confirmation}
                    locked={controls.locked}
                    respondWithOption={respondWithOption}
                    onBack={back}
                />
            ) : (
                <>
                    {promptText}
                    {hasQuestions ? (
                        <ToolFallbackApprovalQuestions
                            questions={approval.questions ?? []}
                            dismissible={approval.dismissible === true}
                            locked={controls.locked}
                            onSend={sendAnswers}
                            onDismiss={controls.dismiss}
                        />
                    ) : canAnswer ? (
                        <ApprovalActions controls={controls} prompt={approval?.prompt} />
                    ) : null}
                    {canAnswer && error ? (
                        <p role="alert" className="aui-tool-fallback-approval-error text-destructive text-xs whitespace-pre-line">
                            {error}
                        </p>
                    ) : null}
                </>
            )}
        </div>
    )
}

function ApprovalConfirmation({
    confirming,
    locked,
    respondWithOption,
    onBack,
}: {
    confirming: ToolApprovalOption
    locked: boolean
    respondWithOption: (option: ToolApprovalOption) => void
    onBack: () => void
}) {
    const confirmMeta = typeof confirming.confirm === "object" ? confirming.confirm : undefined
    const confirmDescription = confirmMeta?.description ?? confirming.description
    return (
        <>
            <p className="aui-tool-fallback-approval-confirm-title font-semibold">
                {confirmMeta?.title ?? `${approvalOptionLabel(confirming)}?`}
            </p>
            {confirmDescription && (
                <p className="aui-tool-fallback-approval-confirm-description text-muted-foreground whitespace-pre-line">
                    {confirmDescription}
                </p>
            )}
            {confirming.grants && confirming.grants.length > 0 && (
                <ul className="aui-tool-fallback-approval-confirm-grants flex flex-col gap-1">
                    {confirming.grants.map((grant) => (
                        <li key={grant}>
                            <code className="aui-tool-fallback-approval-confirm-grant bg-muted rounded px-1.5 py-0.5 text-xs">{grant}</code>
                        </li>
                    ))}
                </ul>
            )}
            <div className="flex items-center gap-2">
                <Button size="sm" className={pressable} onClick={() => respondWithOption(confirming)} disabled={locked}>
                    Confirm
                </Button>
                <Button size="sm" variant="outline" className={pressable} onClick={onBack} disabled={locked}>
                    Back
                </Button>
            </div>
        </>
    )
}

function ApprovalActions({ controls, prompt }: { controls: ApprovalControls; prompt?: string }) {
    const { locked, acceptsText, question, dismissible, dismiss, answer, setAnswer, submitAnswer, declaredOptions, respond } = controls
    const dismissButton = dismissible ? (
        <Button size="sm" variant="outline" className={pressable} onClick={dismiss} disabled={locked}>
            Dismiss
        </Button>
    ) : null

    const answerField = acceptsText ? (
        <div className="aui-tool-fallback-approval-answer flex flex-col items-start gap-2">
            <Textarea
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                disabled={locked}
                aria-label={question ? (prompt ?? "Answer") : "Note"}
                placeholder={question ? "Type your answer" : "Add a note to your decision"}
            />
            {question && (
                <div className="flex items-center gap-2">
                    <Button size="sm" className={pressable} onClick={submitAnswer} disabled={locked}>
                        Send
                    </Button>
                    {dismissButton}
                </div>
            )}
        </div>
    ) : null

    if (declaredOptions && declaredOptions.length > 0) {
        return (
            <>
                <ApprovalOptions options={declaredOptions} controls={controls} dismissButton={dismissButton} />
                {answerField}
            </>
        )
    }

    // A question carries no decision to fabricate, so it renders only what the
    // request declared, even when that leaves nothing to act on here.
    if (question) {
        return (
            <>
                {answerField}
                {!acceptsText && dismissButton && <div className="flex items-center gap-2">{dismissButton}</div>}
            </>
        )
    }
    return (
        <>
            <div className="flex items-center gap-2">
                <Button size="sm" className={pressable} onClick={() => respond(true)} disabled={locked}>
                    Allow
                </Button>
                <Button size="sm" variant="outline" className={pressable} onClick={() => respond(false)} disabled={locked}>
                    Deny
                </Button>
            </div>
            {answerField}
        </>
    )
}

function ApprovalOptions({
    options,
    controls,
    dismissButton,
}: {
    options: readonly ToolApprovalOption[]
    controls: ApprovalControls
    dismissButton: React.ReactNode
}) {
    const { locked, question, handleOption, respond, acceptsText } = controls
    const allowOptions = options.filter((o) => isAllowKind(o.kind))
    const customOptions = options.filter((o) => !isKnownKind(o.kind))
    const rejectOptions = options.filter((o) => isKnownKind(o.kind) && !isAllowKind(o.kind))
    return (
        <div className="flex flex-wrap items-center gap-2">
            {[...allowOptions, ...customOptions, ...rejectOptions].map((option) => (
                <Button
                    key={option.id}
                    size="sm"
                    variant={option === allowOptions[0] ? "default" : "outline"}
                    className={pressable}
                    onClick={() => handleOption(option)}
                    disabled={locked}
                >
                    {approvalOptionLabel(option)}
                </Button>
            ))}
            {rejectOptions.length === 0 && !question && (
                <Button size="sm" variant="outline" className={pressable} onClick={() => respond(false)} disabled={locked}>
                    Deny
                </Button>
            )}
            {!acceptsText && dismissButton}
        </div>
    )
}

const questionAcceptsText = (question: ToolApprovalQuestion) => !question.options?.length || question.allowFreeform === true

const answerLabels = (question: ToolApprovalQuestion, answer: ToolApprovalAnswer | undefined) => [
    ...(answer?.optionIds ?? []).map((id) => question.options?.find((option) => option.id === id)?.label ?? id),
    ...(answer?.text?.trim() ? [answer.text] : []),
]

type ApprovalReceipt = {
    outcome: "allowed" | "refused" | "closed"
    label: string
    option?: string | undefined
}

/**
 * A settled request reads as a past-tense record of what happened to it, so
 * scrolling back never shows a live control for a decision already made.
 */
const approvalReceipt = (approval: NonNullable<ToolCallMessagePart["approval"]>): ApprovalReceipt => {
    if (approval.resolution !== undefined)
        return {
            outcome: "closed",
            label: approval.resolution === "cancelled" ? "Cancelled before a decision" : "Expired before a decision",
        }

    const chosen = approval.optionId === undefined ? undefined : approval.options?.find((option) => option.id === approval.optionId)
    const option = chosen !== undefined ? approvalOptionLabel(chosen) : approval.optionId === undefined ? undefined : approval.optionId
    const answered = isQuestion(approval) || (chosen !== undefined && !isKnownKind(chosen.kind))
    const automatic = approval.isAutomatic ? " automatically" : ""

    if (approval.approved)
        return {
            outcome: "allowed",
            label: `${answered ? "Answered" : "Allowed"}${automatic}`,
            option,
        }
    return {
        outcome: "refused",
        label: `${answered ? "Dismissed" : "Denied"}${automatic}`,
        option,
    }
}

const receiptIcons = {
    allowed: CheckIcon,
    refused: XCircleIcon,
    closed: CircleMinusIcon,
} satisfies Record<ApprovalReceipt["outcome"], React.ElementType>

function ToolFallbackApprovalReceipt({
    approval,
    className,
    focusReceiptRef,
    receiptRef,
    ...props
}: React.ComponentPropsWithoutRef<"div"> & {
    approval: NonNullable<ToolCallMessagePart["approval"]>
    focusReceiptRef: React.MutableRefObject<string | null | undefined>
    receiptRef: React.MutableRefObject<HTMLDivElement | null>
}) {
    useLayoutEffect(() => {
        const shouldFocus = focusReceiptRef.current === approval.id
        focusReceiptRef.current = null
        if (shouldFocus) receiptRef.current?.focus({ preventScroll: true })
    }, [approval.id, focusReceiptRef, receiptRef])

    const receipt = approvalReceipt(approval)
    const Icon = receiptIcons[receipt.outcome]
    const notes = [
        ...new Set([approval.text, approval.reason].filter((value): value is string => typeof value === "string" && value !== "")),
    ]

    return (
        <div
            ref={receiptRef}
            data-slot="tool-fallback-approval-receipt"
            data-outcome={receipt.outcome}
            tabIndex={-1}
            className={cn("aui-tool-fallback-approval-receipt flex flex-col gap-1.5 pt-1", className)}
            {...props}
        >
            {approval.prompt ? (
                <p className="aui-tool-fallback-approval-prompt text-muted-foreground whitespace-pre-line">{approval.prompt}</p>
            ) : null}
            <p className="aui-tool-fallback-approval-receipt-label flex items-center gap-1.5">
                <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
                <span className="font-medium">{receipt.label}</span>
                {receipt.option !== undefined ? <span className="text-muted-foreground">· {receipt.option}</span> : null}
            </p>
            {approval.answers &&
                approval.questions?.map((question) => {
                    const labels = answerLabels(
                        question,
                        approval.answers && Object.hasOwn(approval.answers, question.id) ? approval.answers[question.id] : undefined,
                    )
                    if (labels.length === 0) return null
                    return (
                        <p key={question.id} className="aui-tool-fallback-approval-receipt-answer whitespace-pre-line">
                            <span className="text-muted-foreground">{question.header ?? question.prompt}</span> · {labels.join(", ")}
                        </p>
                    )
                })}
            {notes.map((text) => (
                <p key={text} className="aui-tool-fallback-approval-receipt-note text-muted-foreground whitespace-pre-line">
                    {text}
                </p>
            ))}
        </div>
    )
}

function ToolFallbackApprovalQuestions({
    questions,
    dismissible,
    locked,
    onSend,
    onDismiss,
}: {
    questions: readonly ToolApprovalQuestion[]
    dismissible: boolean
    locked: boolean
    onSend: (answers: Record<string, ToolApprovalAnswer>) => void
    onDismiss: () => void
}) {
    const [selected, setSelected] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map())
    const [typed, setTyped] = useState<ReadonlyMap<string, string>>(() => new Map())

    const toggle = (question: ToolApprovalQuestion, optionId: string) =>
        setSelected((current) => {
            const chosen = current.get(question.id) ?? []
            const next = chosen.includes(optionId)
                ? chosen.filter((id) => id !== optionId)
                : question.multiple
                  ? [...chosen, optionId]
                  : [optionId]
            return new Map(current).set(question.id, next)
        })

    const answerOf = (question: ToolApprovalQuestion): ToolApprovalAnswer => {
        const optionIds = selected.get(question.id) ?? []
        const draft = typed.get(question.id)
        const text = draft?.trim() ? draft : undefined
        return {
            ...(optionIds.length > 0 && { optionIds }),
            ...(text !== undefined && { text }),
        }
    }

    const complete =
        questions.length > 0 &&
        questions.every((question) => {
            const answer = answerOf(question)
            return answer.optionIds !== undefined || answer.text !== undefined
        })

    const send = () => {
        if (locked || !complete) return
        onSend(Object.fromEntries(questions.map((question) => [question.id, answerOf(question)])))
    }

    return (
        <>
            {questions.map((question) => (
                <ApprovalQuestion
                    key={question.id}
                    question={question}
                    chosen={selected.get(question.id) ?? []}
                    draft={typed.get(question.id) ?? ""}
                    locked={locked}
                    onToggle={(optionId) => toggle(question, optionId)}
                    onType={(value) => setTyped((current) => new Map(current).set(question.id, value))}
                />
            ))}
            <div className="flex items-center gap-2">
                <Button size="sm" className={pressable} onClick={send} disabled={locked || !complete}>
                    Send
                </Button>
                {dismissible ? (
                    <Button size="sm" variant="outline" className={pressable} onClick={onDismiss} disabled={locked}>
                        Dismiss
                    </Button>
                ) : null}
            </div>
        </>
    )
}

function ApprovalQuestion({
    question,
    chosen,
    draft,
    locked,
    onToggle,
    onType,
}: {
    question: ToolApprovalQuestion
    chosen: readonly string[]
    draft: string
    locked: boolean
    onToggle: (optionId: string) => void
    onType: (value: string) => void
}) {
    const described = question.options?.some((option) => option.description) ?? false
    return (
        <div
            role="group"
            aria-label={question.prompt}
            data-slot="tool-fallback-approval-question"
            className="aui-tool-fallback-approval-question flex flex-col gap-2"
        >
            <p className="aui-tool-fallback-approval-question-prompt text-foreground whitespace-pre-line">
                {question.header ? (
                    <span className="text-muted-foreground me-1.5 text-xs font-medium uppercase">{question.header}</span>
                ) : null}
                {question.prompt}
            </p>
            {question.options && question.options.length > 0 ? (
                <div className={cn("flex gap-2", described ? "flex-col items-stretch" : "flex-wrap items-center")}>
                    {question.options.map((option) => {
                        const pressed = chosen.includes(option.id)
                        return (
                            <Button
                                key={option.id}
                                size="sm"
                                variant={pressed ? "default" : "outline"}
                                className={cn(
                                    pressable,
                                    described && "h-auto flex-col items-start gap-0.5 py-2 text-start whitespace-normal",
                                )}
                                aria-pressed={pressed}
                                onClick={() => onToggle(option.id)}
                                disabled={locked}
                            >
                                <span>{option.label}</span>
                                {option.description ? <span className="text-xs font-normal opacity-80">{option.description}</span> : null}
                            </Button>
                        )
                    })}
                </div>
            ) : null}
            {questionAcceptsText(question) ? (
                <Textarea
                    value={draft}
                    onChange={(event) => onType(event.target.value)}
                    disabled={locked}
                    aria-label={question.prompt}
                    placeholder={question.options?.length ? "Or type an answer" : "Type your answer"}
                />
            ) : null}
        </div>
    )
}
