import { createClientId } from "@/lib/client-id"
import { browserSession } from "@/services/api/session-lifecycle"
import { tabDialoguesSchema } from "@shared/schemas/assistant-turn"
import type { ModelChoice } from "../ai/use-ai-model-selection"
import type { ResumeContext } from "./use-assistant-context"
import { resetThread, type AssistantThread } from "./use-assistant-turn"
import type { CreationExchange } from "./creation-history"

export type CreationInput = { draftId?: string; prompt: string; sourceIds: string[]; choice?: ModelChoice; context?: ResumeContext; subject?: string | true; thread?: AssistantThread }
export type EditorDialogue = {
    thread: AssistantThread
    history: readonly CreationExchange[]
    sourceIds: string[]
    context?: ResumeContext
    choice?: ModelChoice
}

export type Instructions = ReadonlyMap<string | null, string>
const reloadKey = "shuriva.tab-dialogues"
const expiredTable = { expiredLabel: "上次选择的表", message: "请重新选择目标表。" }

// A selection from an answer is only valid on its original surface. Carry
// the need to reselect across a reload or a return from an unsaved editor.
export function tableReselection(context?: ResumeContext) {
    return context?.selected || context?.confirmed || context?.warning?.expiredLabel ? expiredTable : undefined
}

// One instance per signed-in shell. Never send unfinished text to browser storage.
export class WorkspaceInputs {
    private creation: CreationInput = { prompt: "", sourceIds: [] }
    private pendingTable?: { key: string; sourceId: string; table: string }
    private readonly instructions = new Map<string, Instructions>()
    private readonly editors = new Map<string, EditorDialogue>()

    constructor() {
        if (browserSession.generation || typeof performance === "undefined" ||
            (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type !== "reload") return
        try {
            const stored = sessionStorage.getItem(reloadKey)
            if (!stored) return
            for (const { workspace, subject, ...entry } of tabDialoguesSchema.parse(JSON.parse(stored))) {
                const context = subject === "reselect" ? {
                    scope: JSON.stringify(entry.sourceIds), model: "null", goal: "", awaitingAnswer: false,
                    warning: expiredTable,
                } : undefined
                if (workspace === "new") {
                    const sealed = subject === "sealed" ? true : undefined
                    this.creation = { ...entry, prompt: "", context, subject: sealed, thread: { ...entry.thread, sealedTable: sealed } }
                } else this.editors.set(workspace, { ...entry, history: [], context })
            }
        } catch { /* Storage may be disabled. The in-page conversation still works. */ }
    }

    watchReload() {
        const generation = browserSession.generation
        const clear = () => {
            try { sessionStorage.removeItem(reloadKey) } catch { /* Browser storage unavailable. */ }
        }
        const save = () => {
            if (generation !== browserSession.generation) return
            const items = [...this.editors, ["new", this.creation] as const].flatMap(([workspace, { thread, sourceIds, choice, context }]) => {
                if (!thread?.dialogueRef) return []
                const table = workspace === "new" && this.creation.subject
                const subject = table && table === thread.sealedTable ? "sealed" :
                    table || tableReselection(context) ? "reselect" : undefined
                return [{ workspace, sourceIds, choice, subject, thread: {
                    conversationId: thread.conversationId, dialogueRef: thread.dialogueRef, sourceIds: thread.sourceIds,
                } }]
            })
            try {
                if (items.length) sessionStorage.setItem(reloadKey, JSON.stringify(items))
            } catch { /* A full storage quota must not block navigation. */ }
        }
        clear()
        window.addEventListener("pagehide", save)
        window.addEventListener("pageshow", clear)
        return () => {
            window.removeEventListener("pagehide", save)
            window.removeEventListener("pageshow", clear)
        }
    }

    // Store only the navigation token in history. Cancelling a blocked navigation leaves the task untouched.
    prepareTable(sourceId: string, table: string) {
        const key = createClientId()
        this.pendingTable = { key, sourceId, table }
        return key
    }

    readCreation(key?: string): CreationInput {
        const pending = this.pendingTable
        if (!pending || pending.key !== key) return this.creation
        return {
            draftId: pending.key,
            prompt: this.creation.prompt,
            subject: pending.table,
            sourceIds: [pending.sourceId],
            choice: this.creation.choice,
            thread: this.creation.thread,
            context: { scope: JSON.stringify([pending.sourceId]), model: this.creation.context?.model ?? "null",
                history: this.creation.context?.history, goal: "", awaitingAnswer: false },
        }
    }

    rememberCreation(input: CreationInput) {
        this.pendingTable = undefined
        this.creation = input
    }

    invalidateSource(sourceId: string, reason: "source" | "rule") {
        if (this.pendingTable?.sourceId === sourceId) this.pendingTable = undefined
        if (this.creation.sourceIds.includes(sourceId) || this.creation.thread?.sourceIds.includes(sourceId)) {
            const thread = this.creation.thread
            const prior = this.creation.context
            const context = reason === "rule" && prior && prior.history?.length ? {
                scope: prior.scope, model: prior.model, history: prior.history, goal: "", awaitingAnswer: false,
            } : undefined
            this.creation = { ...this.creation, context, subject: undefined, thread: thread && resetThread(thread, reason) }
        }
        for (const [key, editor] of this.editors) {
            if (editor.sourceIds.includes(sourceId) || editor.thread.sourceIds.includes(sourceId)) {
                this.editors.set(key, { ...editor, history: reason === "rule" ? editor.history : [], context: undefined,
                    thread: resetThread(editor.thread, reason) })
            }
        }
    }

    readEditor(workspaceId?: string) {
        return workspaceId ? this.editors.get(workspaceId) : undefined
    }

    rememberEditor(workspaceId: string, dialogue?: EditorDialogue) {
        if (dialogue) this.editors.set(workspaceId, dialogue)
        else this.editors.delete(workspaceId)
    }

    getInstructions(workspaceId?: string): Instructions {
        return (workspaceId && this.instructions.get(workspaceId)) || new Map()
    }

    setInstructions(workspaceId: string, values: Instructions) {
        if (values.size) this.instructions.set(workspaceId, values)
        else this.instructions.delete(workspaceId)
    }
}
