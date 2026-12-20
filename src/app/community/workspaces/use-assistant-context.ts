import { useState } from "react"
import type { AssistantContinuation, EvidenceBlock, RecentEdits } from "@shared/schemas/assistant-turn"
import type { AssistantReply } from "./use-assistant-turn"
import { privateExchange, recordExchange, userHint, type CreationExchange } from "./creation-history"

type Selection = { label: string; ref: string; fromChoice: boolean }

export type ResumeContext = {
    scope: string
    model: string
    reply?: Omit<AssistantReply, "blocks"> & { blocks: Extract<AssistantReply["blocks"][number], { kind: "question" | "text" }>[] }
    goal: string
    previousInstruction?: string
    recent?: RecentEdits
    clarification?: string
    awaitingAnswer: boolean
    selected?: Selection
    confirmed?: Selection
    pageRef?: string
    warning?: { message: string; expiredLabel?: string }
    history?: readonly CreationExchange[]
    conversationId?: string
}

type View = Omit<ResumeContext, "reply"> & { reply?: AssistantReply; receipt?: string }

function readOnlyHistory(view?: View): ResumeContext | undefined {
    if (!view?.history?.length) return
    const { scope, model, history, conversationId } = view
    return { scope, model, history, conversationId, goal: "", awaitingAnswer: false }
}

// Only the current question can restore controls. Earlier exchanges are read-only text.
function resumeContext(view?: View): ResumeContext | undefined {
    if (!view || !(view.history?.length || view.awaitingAnswer || view.selected || view.confirmed || view.warning || view.pageRef)) return
    const { reply, recent: _recent, receipt: _receipt, ...rest } = view
    if (reply && privateExchange(reply)) return readOnlyHistory(view)
    if (!reply || !view.awaitingAnswer) return rest
    const blocks = reply.blocks.filter(block => block.kind === "question" || block.kind === "text")
    return { ...rest, reply: { ...reply, blocks } }
}

function firstPage(reply: AssistantReply) {
    for (const block of reply.blocks) if (block.kind === "evidence" && block.pageRef) return block.pageRef
}

function continuation(view: View | undefined, surface: "create" | "edit"): AssistantContinuation | undefined {
    if (!view || view.warning) return
    const { reply, goal, selected, pageRef } = view
    const privateReply = reply?.blocks.find((block) => (block.kind === "question" || block.kind === "text") && block.privateContext)
    if (privateReply) {
        if (privateReply.kind === "text" && privateReply.ruleProposal) {
            return view.confirmed ? { objectRef: view.confirmed.ref } : undefined
        }
        if (privateReply.kind === "question" && privateReply.choicesRef) {
            return { objectRef: view.confirmed?.ref, choices: privateReply.options, choicesRef: privateReply.choicesRef }
        }
        return view.previousInstruction ? { previousInstruction: view.previousInstruction } : undefined
    }
    const previousInstruction = !selected || selected.ref === view.confirmed?.ref ? view.previousInstruction : undefined
    const task = { goal, clarification: view.clarification, previousInstruction }
    // A table selected from a completed answer is the subject of the next question.
    // Only a pending clarification needs the original instruction and its conditions.
    if (selected && !selected.fromChoice && !view.awaitingAnswer) return { objectRef: selected.ref }
    if (selected) return { ...task, objectRef: selected.ref }
    const objectRef = view.confirmed?.ref
    const question = reply?.blocks.find((block) => block.kind === "question")
    if (question?.choicesRef) {
        return { ...task, objectRef, choices: question.options, choicesRef: question.choicesRef }
    }
    if (objectRef) {
        if (view.awaitingAnswer) return { ...task, objectRef }
        // A model can ask a follow-up in prose. Keep one user instruction for
        // interpreting a reply on the same table, never as a confirmed value.
        const hint = view.previousInstruction ?? (reply?.blocks.some(block => block.kind === "text") ? reply.instruction : undefined)
        return hint ? { objectRef, previousInstruction: hint } : { objectRef }
    }
    if (view.awaitingAnswer) return task
    // Signed paging and free-form hints are mutually exclusive in the turn contract.
    if (pageRef) return { goal, clarification: view.clarification, pageRef }
    if (!reply && previousInstruction && (surface === "edit" || view.history?.length)) return { previousInstruction }
    // A prose response may contain a follow-up. Only user instructions supply the hint.
    if (reply?.blocks.some(block => block.kind === "text") &&
        reply.blocks.every(block => block.kind === "text" || block.kind === "evidence")) {
        return { previousInstruction: view.previousInstruction ?? reply.instruction }
    }
}

export type AssistantContext = ReturnType<typeof useAssistantContext>
const noHistory: readonly CreationExchange[] = []

function afterRuleSaved(current: View | undefined, requestId?: string) {
    if (!current?.confirmed || current.reply?.requestId !== requestId) return current
    return { ...current, selected: undefined, confirmed: undefined }
}

export function useAssistantContext(scope: string, model: string, initial?: ResumeContext, surface: "create" | "edit" = "create", newConversation?: () => void) {
    const [state, setState] = useState<View | undefined>(initial)
    if (state && state.scope !== scope) setState(undefined)
    else if (state && !state.warning && state.model !== model) {
        // Keep the user's task and explicit selection, never the previous model's reply or options.
        const { goal, clarification, awaitingAnswer, selected, confirmed } = state
        setState(goal && (awaitingAnswer || selected || confirmed) ? { scope, model, goal, clarification, awaitingAnswer, selected, confirmed } : undefined)
    }
    const view = state?.scope === scope && (state.model === model || state.warning) ? state : undefined
    const reply = view?.reply?.blocks.length ? view.reply : undefined
    const next = continuation(view, surface)
    function select(label: string, ref?: string, fromChoice = false) {
        if (!view) return
        if (!ref && fromChoice && view.selected && !view.selected.fromChoice) return
        setState({ ...view, selected: ref ? { label, ref, fromChoice } : undefined })
    }
    return {
        reply,
        history: view?.history ?? noHistory,
        receipt: view?.receipt,
        ruleSaved(receipt: string) {
            if (surface === "create") setState({ scope, model, goal: "", awaitingAnswer: false, receipt })
            else setState(current => afterRuleSaved(current, reply?.requestId))
        },
        warning: view?.warning,
        invalidate(reason = "") {
            setState((current) => {
                if (!current || current.reply?.requestId !== view?.reply?.requestId) return current
                const expiredLabel = current.selected?.label ?? current.confirmed?.label ?? current.warning?.expiredLabel
                if (!expiredLabel && !reason) return undefined
                return {
                    scope, model, goal: current.goal, awaitingAnswer: false,
                    warning: { message: reason, expiredLabel },
                }
            })
        },
        selected: view?.selected ?? view?.confirmed,
        suggestion: view?.selected?.fromChoice ? view.selected.label : undefined,
        recent: view?.recent,
        resume: resumeContext(view),
        next,
        // A committed edit starts a fresh scope. No evidence, selections or confirmed values cross revisions.
        committed(savedScope: string, previousInstruction: string | undefined, recent: RecentEdits) {
            setState({ scope: savedScope, model, goal: "", previousInstruction, recent, awaitingAnswer: false })
        },
        remember(response: AssistantReply) {
            const confirmed = view?.selected ?? view?.confirmed
            const awaitingAnswer = response.blocks.some((block) => block.kind === "question")
            const record = surface === "create" ? {
                history: recordExchange(view?.history ?? noHistory, response), conversationId: response.conversationId,
            } : undefined
            if (response.blocks.some((block) => (block.kind === "text" || block.kind === "question") && block.privateContext)) {
                const proposal = response.blocks.some(block => block.kind === "text" && block.ruleProposal)
                const reference = !proposal && !awaitingAnswer && view?.previousInstruction?.startsWith("display-rule:") ? view.previousInstruction : undefined
                setState({ ...record, scope, model, reply: { ...response, instruction: "" }, goal: "", awaitingAnswer,
                    confirmed, recent: view?.recent, previousInstruction: reference })
                return
            }
            const goal = view?.awaitingAnswer && view.goal ? view.goal : response.instruction
            // A structured question can follow a prose question. Never promote the earlier hint to a goal.
            let previousInstruction = awaitingAnswer && next?.objectRef === confirmed?.ref ? next?.previousInstruction : undefined
            // Keep submitted clarifications only while another question is pending.
            const supplement = view?.clarification ? view.clarification + "\n" + response.instruction : response.instruction
            if (!awaitingAnswer && view?.awaitingAnswer && response.blocks.some((block) => block.kind === "text")) {
                // A prose reply can still be a follow-up. Retain the user task
                // and answer as a single bounded hint, never as confirmed values.
                const hint = [next?.previousInstruction, goal, supplement].filter(Boolean).join("\n")
                previousInstruction = hint.length <= 8000 ? hint : goal
            }
            const pageRef = firstPage(response)
            if (surface === "create" && !view?.awaitingAnswer && (!pageRef || confirmed) && !privateExchange(response) &&
                response.blocks.some(block => block.kind === "text") && !awaitingAnswer) {
                previousInstruction = userHint(next?.previousInstruction, response.instruction)
            }
            let clarification: string | undefined
            if (awaitingAnswer && view?.awaitingAnswer) {
                if (view.selected?.fromChoice || response.instruction === goal) clarification = view.clarification
                else clarification = supplement.length <= 8000 ? supplement : response.instruction
            }
            setState({ ...record, scope, model, reply: response, recent: confirmed ? undefined : view?.recent, goal, previousInstruction, clarification, awaitingAnswer, confirmed, pageRef })
        },
        clear() { setState(readOnlyHistory(view)) },
        startOver() { setState(undefined); newConversation?.() },
        select,
        edited() {
            // Editing a suggested answer turns it into free text, even if it later matches the label again.
            if (view?.selected?.fromChoice) setState({ ...view, selected: undefined })
        },
        page(block: EvidenceBlock) {
            if (view) setState((current) => current === view ? { ...view, pageRef: block.pageRef } : current)
        },
    }
}
