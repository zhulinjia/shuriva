import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { randomUUID } from "node:crypto"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"

type Task = { instruction: string; datasourceIds: string[]; current?: WorkspaceDocument; targetComponentId?: string }
export function assistantInput(
    { instruction, datasourceIds, current, targetComponentId }: Task,
    aiModel: AssistantTurn["aiModel"] = { provider: "custom", serviceId: "71b8459e-0e16-40da-9aeb-d2a8775e59cb", serviceRevision: 1, modelId: "test-model" },
): AssistantTurn {
    return {
        requestId: randomUUID(), instruction, datasourceIds, aiModel,
        surface: current ? "edit" : "create",
        ...(current && { editor: { kind: "newDraft", localRevision: 0, document: current, targetComponentId } }),
    }
}
export const turnOptions = { session: "test-session", assertCurrent() {} }

export function toolCall(tool: string, args: object) {
    return { kind: "call", tool, args }
}

export type MockContext = { results: { ref: string; tool: string; data: unknown }[] }
export function finishDraft(ref: string) {
    return { kind: "finish", blocks: [{ kind: "draft", ref }] }
}

export async function scriptedDraft(
    sources: GenerationSources,
    task: Task,
    mode: "create" | "replace" | "operations" | "count",
    output: (observation: unknown) => unknown,
    tableName?: string,
) {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            if (!results.length && task.current) return toolCall("describe_workspace", {})
            if (!results.length && tableName) return toolCall("describe_dataset", { sourceId: task.datasourceIds[0], tableName })
            const last = results.at(-1)
            if (last?.tool === "propose_workspace") return finishDraft(last.ref)
            return toolCall("propose_workspace", { mode, candidate: output(last?.data) })
        },
    }))
    const blocks = await assistant.turn(assistantInput(task), turnOptions)
    const draft = blocks.find((block) => block.kind === "draft")
    if (!draft) throw new Error("Expected a validated draft")
    return draft.document
}
