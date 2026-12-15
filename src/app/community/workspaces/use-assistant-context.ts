import { useState } from "react"
import type { AssistantContinuation, EvidenceBlock } from "@shared/schemas/assistant-turn"
import type { AssistantReply } from "./use-assistant-turn"

type Selection = { label: string; ref: string; fromChoice: boolean }

export type ResumeContext = {
    scope: string
    model: string
    reply?: Omit<AssistantReply, "blocks"> & { blocks: Extract<AssistantReply["blocks"][number], { kind: "question" }>[] }
    goal: string
    clarification?: string
    awaitingAnswer: boolean
    selected?: Selection
    confirmed?: Selection
    pageRef?: string
    warning?: { message: string; expiredLabel?: string }
}

type View = Omit<ResumeContext, "reply"> & { reply?: AssistantReply }

// Restore only the pending question and signed references. Result rows never enter the navigation cache.
function resumeContext(view?: View): ResumeContext | undefined {
    if (!view || !(view.awaitingAnswer || view.selected || view.confirmed || view.warning || view.pageRef)) return
    const { reply, ...rest } = view
    if (!reply || !view.awaitingAnswer) return rest
    const blocks = reply.blocks.filter((block) => block.kind === "question")
    return { ...rest, reply: { ...reply, blocks } }
}

function firstPage(reply: AssistantReply) {
    for (const block of reply.blocks) if (block.kind === "evidence" && block.pageRef) return block.pageRef
}

function continuation(view: View | undefined): AssistantContinuation | undefined {
    if (!view || view.warning) return
    const { reply, goal, selected, pageRef } = view
    const task = { goal, clarification: view.clarification }
    // A table selected from a completed answer is the subject of the next question.
    // Only a pending clarification needs the original instruction and its conditions.
    if (selected && !selected.fromChoice && !view.awaitingAnswer) return { objectRef: selected.ref }
    if (selected) return { ...task, objectRef: selected.ref }
    const objectRef = view.confirmed?.ref
    const question = reply?.blocks.find((block) => block.kind === "question")
    if (question?.options.length && question.choicesRef) {
        return { ...task, objectRef, choices: question.options, choicesRef: question.choicesRef }
    }
    if (objectRef) return view.awaitingAnswer ? { ...task, objectRef } : { objectRef }
    if (view.awaitingAnswer) return task
    if (pageRef) return { ...task, pageRef }
}

export type AssistantContext = ReturnType<typeof useAssistantContext>

export function useAssistantContext(scope: string, model: string, initial?: ResumeContext) {
    const [state, setState] = useState<View | undefined>(initial)
    if (state && state.scope !== scope) setState(undefined)
    else if (state && !state.warning && state.model !== model) {
        // Keep the user's task and explicit selection, never the previous model's reply or options.
        const { goal, clarification, awaitingAnswer, selected, confirmed } = state
        setState(awaitingAnswer || selected || confirmed ? { scope, model, goal, clarification, awaitingAnswer, selected, confirmed } : undefined)
    }
    const view = state?.scope === scope && (state.model === model || state.warning) ? state : undefined
    const reply = view?.reply?.blocks.length ? view.reply : undefined
    const next = continuation(view)
    function select(label: string, ref?: string, fromChoice = false) {
        if (!view) return
        setState({ ...view, selected: ref ? { label, ref, fromChoice } : undefined })
    }
    return {
        reply,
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
        resume: resumeContext(view),
        next,
        remember(response: AssistantReply) {
            const confirmed = view?.selected ?? view?.confirmed
            const awaitingAnswer = response.blocks.some((block) => block.kind === "question")
            const goal = view?.awaitingAnswer ? view.goal : response.instruction
            // Keep submitted clarifications only while another question is pending.
            const supplement = view?.clarification ? view.clarification + "\n" + response.instruction : response.instruction
            let clarification: string | undefined
            if (awaitingAnswer && view?.awaitingAnswer) {
                if (view.selected?.fromChoice) clarification = view.clarification
                else clarification = supplement.length <= 8000 ? supplement : response.instruction
            }
            setState({ scope, model, reply: response, goal, clarification, awaitingAnswer, confirmed, pageRef: firstPage(response) })
        },
        clear() { setState(undefined) },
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
