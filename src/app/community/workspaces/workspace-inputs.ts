import { createClientId } from "@/lib/client-id"
import type { ModelChoice } from "../ai/use-ai-model-selection"
import type { ResumeContext } from "./use-assistant-context"

export type CreationInput = { draftId?: string; prompt: string; sourceIds: string[]; choice?: ModelChoice; context?: ResumeContext; subject?: string }

export type Instructions = ReadonlyMap<string | null, string>

// One instance per signed-in shell. Never send unfinished text to browser storage.
export class WorkspaceInputs {
    private creation: CreationInput = { prompt: "", sourceIds: [] }
    private pendingTable?: { key: string; sourceId: string; table: string }
    private readonly instructions = new Map<string, Instructions>()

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
        }
    }

    rememberCreation(input: CreationInput) {
        this.pendingTable = undefined
        this.creation = input
    }

    invalidateCreation(sourceId: string) {
        if (this.pendingTable?.sourceId === sourceId) this.pendingTable = undefined
        if (this.creation.sourceIds.includes(sourceId)) {
            this.creation = { ...this.creation, context: undefined, draftId: undefined, subject: undefined }
        }
    }

    getInstructions(workspaceId?: string): Instructions {
        return (workspaceId && this.instructions.get(workspaceId)) || new Map()
    }

    setInstructions(workspaceId: string, values: Instructions) {
        if (values.size) this.instructions.set(workspaceId, values)
        else this.instructions.delete(workspaceId)
    }
}
