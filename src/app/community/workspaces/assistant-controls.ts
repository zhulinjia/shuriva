import { taskBlocker, type AssistantBlock, type AssistantContinuation, type EvidenceBlock } from "@shared/schemas/assistant-turn"

export type Selection = { label: string; ref?: string; subject?: string | true; fromChoice: boolean; focus?: EvidenceBlock["focus"]; limited: boolean }
export type ScopeWarning = { message: string; expiredLabel?: string; component?: true }
type Controls = {
    selected?: Selection
    warning?: ScopeWarning
    reply?: { blocks: AssistantBlock[] }
    recentRule?: AssistantContinuation["recentRule"]
    optionIndex?: number
}

export const expiredTable = { expiredLabel: "上次选择的表", message: "请重新选择目标表。" }
export const expiredComponent = { expiredLabel: "上次选择的组件", component: true as const, message: "请重新选择目标组件。" }

export function selectedTable(subject: string | true, sourceId?: string): Selection {
    return { label: subject === true ? "上次选择的表" : subject, subject, limited: true, fromChoice: false,
        focus: subject !== true && sourceId ? { sourceId, tableName: subject } : undefined }
}

// Changing focus, committing an edit or starting a new topic must never widen a limit.
export function retainedScope(view?: Controls) {
    const selected = view?.selected?.limited ? { ...view.selected, fromChoice: false } : undefined
    const warning = view?.warning?.expiredLabel ? view.warning : undefined
    return { selected, warning }
}

// Only the active, signed question may supply an option index. Neither a blocked
// question nor a soft focus can override the explicitly restricted table.
export function activeControls(view?: Controls): AssistantContinuation | undefined {
    if (!view || view.warning?.expiredLabel) return
    const { selected, reply, recentRule } = view
    const objectRef = selected?.limited ? selected.ref : undefined
    const question = reply?.blocks.find(block => block.kind === "question")
    if (view.optionIndex !== undefined && reply && question?.choicesRef && question.options[view.optionIndex] && !taskBlocker(reply.blocks)) {
        return { objectRef, choices: question.options, choicesRef: question.choicesRef, optionIndex: view.optionIndex, recentRule }
    }
    if (objectRef || recentRule) return { objectRef, recentRule }
}

export function reloadSubject(table: string | true | undefined, sealed: string | true | undefined, component: boolean, scope?: Controls) {
    if (component || scope?.warning?.component) return "component"
    if (table && table === sealed) return "sealed"
    if (table || scope?.selected?.limited || scope?.warning?.expiredLabel) return "reselect"
}
