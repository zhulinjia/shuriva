import { useState } from "react"
import type { AssistantContinuation, EvidenceBlock, RecentEdits } from "@shared/schemas/assistant-turn"
import { activeControls, expiredComponent, expiredTable, retainedScope, type ScopeWarning, type Selection } from "./assistant-controls"
import type { AssistantReply } from "./use-assistant-turn"
import { privateExchange, recordExchange, type CreationExchange } from "./creation-history"

export type ResumeContext = {
    scope: string
    model: string
    reply?: Omit<AssistantReply, "blocks"> & { blocks: Extract<AssistantReply["blocks"][number], { kind: "question" | "text" }>[] }
    selected?: Selection
    optionIndex?: number
    warning?: ScopeWarning
    history?: readonly CreationExchange[]
}

type View = Omit<ResumeContext, "reply"> & {
    reply?: AssistantReply
    retryInstruction?: string
    recent?: RecentEdits
    recentRule?: AssistantContinuation["recentRule"]
}

// Only the current question can restore controls. Earlier exchanges are read-only text.
function resumeContext(view?: View): ResumeContext | undefined {
    if (!view) return
    const { scope, model, history, selected, warning, reply } = view
    const base = { scope, model, history, selected, warning }
    if (!reply || privateExchange(reply) || !reply.blocks.some(block => block.kind === "question" && !block.blocked)) {
        return history?.length || selected || warning ? base : undefined
    }
    const blocks = reply.blocks.filter(block => block.kind === "question" || block.kind === "text")
    return { ...base, optionIndex: view.optionIndex, reply: { ...reply, blocks } }
}

export type AssistantContext = ReturnType<typeof useAssistantContext>
const noHistory: readonly CreationExchange[] = []

export function useAssistantContext(scope: string, model: string, initial?: ResumeContext, surface: "create" | "edit" = "create", newConversation?: () => void) {
    const [state, setState] = useState<View | undefined>(initial)
    if (state && state.scope !== scope) setState({ scope, model, history: state.history, ...retainedScope(state) })
    else if (state && state.model !== model) {
        const { selected, warning, history } = state
        setState({ scope, model, history, warning,
            selected: selected?.fromChoice && !selected.limited ? undefined : selected })
    }
    const view = state?.scope === scope && state.model === model ? state : undefined
    const reply = view?.reply?.blocks.length ? view.reply : undefined
    const retained = retainedScope(view)
    function select(label: string, ref?: string, focus?: EvidenceBlock["focus"], index?: number) {
        if (!view) return
        if (retained.selected) {
            setState({ ...view, optionIndex: index })
            return
        }
        setState({ ...view, optionIndex: index,
            selected: ref ? { label, ref, fromChoice: index !== undefined, focus, limited: false } : undefined })
    }
    return {
        reply,
        retryInstruction: view?.retryInstruction,
        history: view?.history ?? noHistory,
        warning: view?.warning,
        invalidate(reason = "", tableTarget?: string) {
            setState(current => {
                if (current?.reply?.requestId !== view?.reply?.requestId) return current
                if (!current && !tableTarget) return current
                const expiredLabel = (current?.selected?.limited ? current.selected.label : undefined)
                    ?? current?.warning?.expiredLabel ?? tableTarget
                return { scope, model, history: current?.history, retryInstruction: !expiredLabel ? current?.retryInstruction : undefined,
                    warning: expiredLabel || reason ? { message: reason, expiredLabel } : undefined }
            })
        },
        selected: view?.selected,
        focus: view?.selected?.limited ? undefined : view?.selected?.focus,
        restrict(limited: boolean) {
            if (!view?.selected) return
            // A question issued before narrowing the scope is no longer actionable.
            setState({ ...view, reply: undefined, optionIndex: undefined, selected: { ...view.selected, limited } })
        },
        suggestion: view?.selected?.fromChoice ? view.selected.label : undefined,
        recent: view?.recent,
        resume: resumeContext(view),
        next: activeControls(view),
        committed(savedScope: string, recent: RecentEdits, recentRule?: AssistantContinuation["recentRule"], answer?: AssistantReply) {
            const reply = answer?.blocks.some(block => block.kind === "question" && !block.privateContext) ? answer : undefined
            setState({ scope: savedScope, model, recent, recentRule, reply, ...retained })
        },
        rememberFailure(exchange: CreationExchange) {
            setState(current => ({ ...current, scope, model, history: [...(current?.history ?? []), exchange],
                reply: undefined, optionIndex: undefined }))
        },
        remember(response: AssistantReply) {
            const history = surface === "create" ? recordExchange(view?.history ?? noHistory, response) : undefined
            const privateReply = privateExchange(response)
            setState({ scope, model, history, ...retained, reply: privateReply ? { ...response, instruction: "" } : response,
                retryInstruction: response.canReuseInstruction && !privateReply ? response.instruction : undefined,
                recent: view?.recent, recentRule: view?.recentRule })
        },
        release() { setState({ scope, model, history: view?.history, recent: view?.recent }) },
        requireComponent() { setState({ scope, model, warning: expiredComponent }) },
        clear() { setState({ scope, model, history: view?.history, ...retained }) },
        changeSources(ids: string[], restricted = false) {
            setState({ scope: JSON.stringify(ids), model, history: view?.history, warning: retained.warning ??
                (retained.selected || restricted ? expiredTable : undefined) })
        },
        forgetSource(restricted = false) {
            setState({ scope, model, warning: retained.warning ??
                (retained.selected || restricted ? expiredTable : undefined) })
        },
        startOver(expireSealed = false) {
            setState({ scope, model, ...(expireSealed || retained.selected?.subject === true ? { warning: expiredTable } : retained) })
            newConversation?.()
        },
        select,
        edited() {
            if (view && (view.optionIndex !== undefined || view.selected?.fromChoice)) {
                const selected = view.selected?.fromChoice ? retained.selected : view.selected
                setState({ ...view, selected, optionIndex: undefined })
            }
        },
    }
}
