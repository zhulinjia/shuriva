import { useState } from "react"
import { MAX_ASSISTANT_INSTRUCTION } from "@shared/assistant-limits"
import { taskBlocker, type AssistantContinuation, type EvidenceBlock, type RecentEdits } from "@shared/schemas/assistant-turn"
import type { AssistantReply } from "./use-assistant-turn"
import { privateExchange, recordExchange, taskHint, type CreationExchange } from "./creation-history"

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
}

type View = Omit<ResumeContext, "reply"> & { reply?: AssistantReply; receipt?: string }

function readOnlyHistory(view?: View): ResumeContext | undefined {
    if (!view?.history?.length) return
    const { scope, model, history } = view
    return { scope, model, history, goal: "", awaitingAnswer: false }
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
    if (!view || view.warning?.expiredLabel) return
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
    // An interruption has no answer to collect. The server resumes the sealed
    // task on request, after rechecking its scope and workspace revision.
    if (reply && taskBlocker(reply.blocks)) {
        const objectRef = selected?.ref ?? view.confirmed?.ref
        return objectRef ? { objectRef } : pageRef ? { pageRef } : undefined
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

export function useAssistantContext(scope: string, model: string, initial?: ResumeContext, surface: "create" | "edit" = "create", newConversation?: () => void) {
    const [state, setState] = useState<View | undefined>(initial)
    if (state && state.scope !== scope) setState(undefined)
    else if (state && state.model !== model) {
        // Keep the user's task and explicit selection, never the previous model's reply or options.
        const { goal, clarification, awaitingAnswer, selected, confirmed, warning, history } = state
        const base = { scope, model, history, goal: "", awaitingAnswer: false }
        if (warning?.expiredLabel) setState({ ...base, warning })
        else setState(goal && (awaitingAnswer || selected || confirmed)
            ? { ...base, goal, clarification, awaitingAnswer, selected, confirmed } : base)
    }
    const view = state?.scope === scope && state.model === model ? state : undefined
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
            setState({ scope, model, history: view?.history, goal: "", awaitingAnswer: false, receipt })
        },
        warning: view?.warning,
        invalidate(reason = "", tableTarget?: string) {
            setState((current) => {
                if (current?.reply?.requestId !== view?.reply?.requestId) return current
                if (!current && !tableTarget) return current
                const expiredLabel = current?.selected?.label ?? current?.confirmed?.label ?? current?.warning?.expiredLabel ?? tableTarget
                // Keep the read-only transcript and an unfinished user task. Never
                // replay options, evidence, edits or private instructions after a refresh.
                const pending = !!current?.awaitingAnswer && !!current.goal && !(current.reply && privateExchange(current.reply))
                return {
                    scope, model, history: current?.history,
                    goal: pending ? current.goal : "", clarification: pending ? current.clarification : undefined,
                    awaitingAnswer: pending,
                    warning: expiredLabel || reason ? { message: reason, expiredLabel } : undefined,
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
            const awaitingAnswer = !taskBlocker(response.blocks) && response.blocks.some((block) => block.kind === "question")
            const record = surface === "create" ? {
                history: recordExchange(view?.history ?? noHistory, response),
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
            const pageRef = firstPage(response)
            if ((!pageRef || confirmed) && !privateExchange(response) &&
                response.blocks.some(block => block.kind === "text") && !awaitingAnswer) {
                previousInstruction = taskHint(next, response.instruction)
            }
            let clarification: string | undefined
            if (awaitingAnswer && view?.awaitingAnswer) {
                if (view.selected?.fromChoice || response.instruction === goal) clarification = view.clarification
                else clarification = supplement.length <= MAX_ASSISTANT_INSTRUCTION ? supplement : response.instruction
            }
            setState({ ...record, scope, model, reply: response, recent: confirmed ? undefined : view?.recent, goal, previousInstruction, clarification, awaitingAnswer, confirmed, pageRef })
        },
        clear() { setState(readOnlyHistory(view)) },
        changeSources(ids: string[]) {
            const prior = readOnlyHistory(view)
            setState(prior && { ...prior, scope: JSON.stringify(ids) })
        },
        forgetSource() { setState(undefined) },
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
