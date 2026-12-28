import { createClientId } from "@/lib/client-id"
import { browserSession } from "@/services/api/session-lifecycle"
import { MAX_ASSISTANT_DATASOURCES, tabDialoguesSchema } from "@shared/schemas/assistant-turn"
import type { ModelChoice } from "../ai/use-ai-model-selection"
import type { ResumeContext } from "./use-assistant-context"
import { expiredComponent, expiredTable, reloadSubject, selectedTable } from "./assistant-controls"
import { resetThread, type AssistantThread } from "./use-assistant-turn"
import { appendEvent, reloadThread, type CreationExchange } from "./creation-history"

export type CreationInput = { draftId?: string; prompt: string; sourceIds: string[]; choice?: ModelChoice; context?: ResumeContext; subject?: string | true; limited?: boolean; thread?: AssistantThread }
export type EditorDialogue = {
    thread?: AssistantThread
    history: readonly CreationExchange[]
    sourceIds: string[]
    context?: ResumeContext
    choice?: ModelChoice
    restriction?: string
}

const reloadKey = "shuriva.tab-dialogues"

// A selection from an answer is only valid on its original surface. Carry
// the need to reselect across a reload or a return from an unsaved editor.
export function tableReselection(context?: ResumeContext) {
    if (context?.warning?.component) return expiredComponent
    return context?.selected?.limited || context?.warning?.expiredLabel ? expiredTable : undefined
}

// One instance per signed-in shell. Never send unfinished text to browser storage.
export class WorkspaceInputs {
    private creation: CreationInput = { prompt: "", sourceIds: [] }
    private pendingTable?: { key: string; sourceId: string; table: string }
    private readonly instructions = new Map<string, string>()
    private readonly editors = new Map<string, EditorDialogue>()

    constructor() {
        if (browserSession.generation || typeof performance === "undefined" ||
            (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type !== "reload") return
        try {
            const stored = sessionStorage.getItem(reloadKey)
            if (!stored) return
            for (const { workspace, subject, ...entry } of tabDialoguesSchema.parse(JSON.parse(stored))) {
                const sealed = subject === "sealed" && entry.thread.dialogueRef ? true : undefined
                const context = subject ? {
                    scope: JSON.stringify(entry.sourceIds), model: "null",
                    warning: subject === "component" ? expiredComponent : sealed ? undefined : expiredTable,
                    selected: workspace !== "new" && sealed ? selectedTable(true) : undefined,
                } : undefined
                const thread: AssistantThread = { ...entry.thread, sealedTable: sealed, restoreHistory: entry.thread.dialogueRef ? true : undefined }
                if (workspace === "new") {
                    this.creation = { ...entry, prompt: "", context, subject: sealed, limited: sealed, thread }
                } else this.editors.set(workspace, { ...entry, thread, history: [], context })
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
                if (!thread) return []
                const table = workspace === "new" ? this.creation.limited && this.creation.subject
                    : context?.selected?.limited && context.selected.subject
                const subject = reloadSubject(table || undefined, thread.sealedTable, !!this.editors.get(workspace)?.restriction, context)
                return [{ workspace, sourceIds: sourceIds.length > MAX_ASSISTANT_DATASOURCES ? [] : sourceIds,
                    choice, subject, thread: reloadThread(thread) }]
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
                history: this.creation.context?.history },
        }
    }

    rememberCreation(input: CreationInput) {
        this.pendingTable = undefined
        this.creation = input
    }

    discardDraft() {
        // The draft editor unmounts immediately. Record the action in the retained creation thread.
        if (this.creation.thread) this.creation.thread = appendEvent(this.creation.thread, "discarded")
    }

    invalidateSource(sourceId: string) {
        if (this.pendingTable?.sourceId === sourceId) this.pendingTable = undefined
        if (this.creation.sourceIds.includes(sourceId) || this.creation.thread?.sourceIds.includes(sourceId)) {
            const thread = this.creation.thread
            const prior = this.creation.context
            const warning = tableReselection(prior) ?? (this.creation.limited && this.creation.subject ? expiredTable : undefined)
            const context = warning ? {
                scope: JSON.stringify(this.creation.sourceIds), model: prior?.model ?? "null", warning,
            } : undefined
            this.creation = { ...this.creation, context, subject: undefined,
                thread: thread && resetThread(thread, this.creation.sourceIds.includes(sourceId)) }
        }
        for (const [key, editor] of this.editors) {
            if (editor.sourceIds.includes(sourceId) || editor.thread?.sourceIds.includes(sourceId)) {
                const warning = tableReselection(editor.context)
                this.editors.set(key, { ...editor, history: [],
                    context: warning ? { scope: JSON.stringify(editor.sourceIds), model: "null", warning } : undefined,
                    thread: editor.thread && resetThread(editor.thread, editor.sourceIds.includes(sourceId)) })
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

    getInstructions(workspaceId?: string) {
        return (workspaceId && this.instructions.get(workspaceId)) || ""
    }

    setInstructions(workspaceId: string, value: string) {
        if (value) this.instructions.set(workspaceId, value)
        else this.instructions.delete(workspaceId)
    }
}
