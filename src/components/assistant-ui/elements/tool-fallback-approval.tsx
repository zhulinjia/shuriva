"use client"

import { forwardRef, useCallback, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef } from "react"
import type { ToolApprovalOption } from "@assistant-ui/react"
import { ToolFallbackApprovalReceipt } from "./tool-approval-receipt"
import { ToolFallbackApprovalQuestions } from "./tool-approval-questions"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { offersInterruptAction } from "./tool-fallback-helpers"
import {
    approvalOptionLabel,
    isAllowKind,
    isKnownKind,
    isSettled,
    useToolApproval,
    type ApprovalRequest,
} from "./use-tool-approval"

const pressable = "active:scale-[0.98]"

type ToolFallbackApprovalProps = React.ComponentPropsWithoutRef<"div"> & ApprovalRequest
type ApprovalControls = ReturnType<typeof useToolApproval>["controls"]

export const ToolFallbackApproval = forwardRef<HTMLDivElement, ToolFallbackApprovalProps>(function ToolFallbackApproval(
    { approval, status, addResult, resume, interrupt, respondToApproval, ...props },
    ref,
) {
    const carryFocusRef = useRef(false)
    return (
        <ToolFallbackApprovalImpl
            key={approval?.id}
            request={{ approval, status, addResult, resume, interrupt, respondToApproval }}
            carryFocusRef={carryFocusRef}
            forwardedRef={ref}
            {...props}
        />
    )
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

function approvalClass(confirming: boolean, questions: boolean) {
    if (confirming) return "aui-tool-fallback-approval-confirm flex flex-col gap-2 pt-1"
    return questions
        ? "aui-tool-fallback-approval flex flex-col gap-3 pt-1"
        : "aui-tool-fallback-approval flex flex-col gap-2 pt-1"
}

function ToolFallbackApprovalImpl({
    className,
    forwardedRef,
    carryFocusRef,
    request,
    ...props
}: React.ComponentPropsWithoutRef<"div"> & {
    forwardedRef: React.ForwardedRef<HTMLDivElement>
    carryFocusRef: React.MutableRefObject<boolean>
    request: ApprovalRequest
}) {
    const { approval, status, interrupt, respondToApproval } = request
    const { receiptRef, focusReceiptRef, setPendingGroup, focusPendingGroup } = useApprovalFocus(approval?.id, forwardedRef, carryFocusRef)
    const { canAnswer, hidePendingApproval, confirming, controls, error, back, respondWithOption, sendAnswers } =
        useToolApproval(request, focusPendingGroup)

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

    return (
        <div
            data-slot={confirmation ? "tool-fallback-approval-confirm" : "tool-fallback-approval"}
            tabIndex={-1}
            className={cn(approvalClass(!!confirmation, hasQuestions), className)}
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
