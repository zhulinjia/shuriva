import { readableField } from "./native-query.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { aiFailure } from "../../server/ai/failure.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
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

// Exercise the local diagnostic when a dedicated failure explanation is unavailable.
// A scoped proposal must never silently become a second unrestricted workspace request.
export async function unavailableExplanation(context: unknown, options: { finishMode?: string; tools: object }): Promise<never> {
    assert.equal(options.finishMode, "explanation")
    assert.partialDeepStrictEqual(context, { purpose: "explain_failure" })
    assert.deepEqual(Object.keys(options.tools), [])
    assert.doesNotMatch(JSON.stringify(context), /private-|SELECT |"results":|"queries":/)
    throw aiFailure("ai_provider_unavailable")
}

export function assertClarification(blocks: AssistantBlock[]) {
    assert.equal(blocks.length, 1)
    const [question] = blocks
    assert.ok(question?.kind === "question" && (question.options.length ? question.choicesRef : !question.choicesRef) && question.text.trim())
    assert.doesNotMatch(question.text, /ai_invalid_|ai_query_|ai_tool_/)
    return question
}

export function proposalDocument<T extends object>(document: T) {
    const { version: _version, ...input } = document as T & { version?: number }
    return input
}

export function toolCall(tool: string, args: object) {
    return { kind: "call", tool, args }
}

export type MockContext = { results: { ref: string; tool: string; data: unknown }[] }
export function finishDraft(ref: string) {
    return { kind: "finish", blocks: [{ kind: "draft", ref }] }
}

export async function scriptedTurn(
    sources: GenerationSources,
    task: Task,
    mode: "create" | "replace" | "operations" | "count",
    output: (observation: unknown) => unknown,
    tableName?: string,
) {
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(context, options)
            const { results } = context as MockContext
            if (!results.length && task.current) return toolCall("describe_workspace", {})
            if (!results.length && tableName) return toolCall("describe_dataset", { sourceId: task.datasourceIds[0], tableName })
            const last = results.at(-1)
            if (last?.tool === "propose_workspace") return finishDraft(last.ref)
            const content = output(last?.data)
            if (mode === "operations") return toolCall("propose_workspace", content as object)
            if (mode === "count") return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: task.targetComponentId, changes: content }] })
            return toolCall("propose_workspace", { [mode]: proposalDocument(content as object) })
        },
    }))
    return assistant.turn(assistantInput(task), turnOptions)
}

export async function scriptedDraft(...params: Parameters<typeof scriptedTurn>) {
    return assertDraft(await scriptedTurn(...params))
}

export function assertDraft(blocks: AssistantBlock[]) {
    const draft = blocks.find((block) => block.kind === "draft")
    assert.ok(draft, "Expected a validated draft")
    assert.equal(draft.document.version, 3)
    return draft.document
}

export function fixtureAccess(tables: Record<string, string[]>) {
    return { version: 3 as const, tables: Object.entries(tables).map(([name, fields]) => ({
        name, columns: fields.map(readableField),
    })) }
}

export function fixtureSchema<T extends { tables: { name: string; columns: { name: string }[] }[]; warnings: never[] }>(schema: T) {
    const access = fixtureAccess(Object.fromEntries(schema.tables.map(t => [t.name, t.columns.map(c => c.name)])))
    return { ...schema, preferences: { ...emptyDatasourcePreferences(), access } }
}

// Metadata-only double for tool orchestration tests. The native read suite uses SQLite.
export const fixturePrepareRead: NonNullable<GenerationSources["prepareRead"]> = async query =>
    ({ columns: query.fields.map(name => ({ name, type: "text" })) })

// Deliberately scripted provider and metadata double. Real prepares are covered by assistant-native-read.
export function scriptedReads(datasourceId: string, steps: object[], options: {
    engine?: "mysql" | "postgresql" | "sqlite"
    reject?: (query: WorkspaceDocument["queries"][number]) => void
} = {}) {
    const requests: unknown[] = []
    const contracts: string[][] = []
    const prepared: WorkspaceDocument["queries"] = []
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: datasourceId, engine: options.engine ?? "sqlite", name: "演示" }),
        isScopeCurrent: () => true,
        describe: async () => fixtureSchema({ warnings: [], tables: [{
            name: "events", columns: [
                { name: "id", type: "INTEGER", nullable: false, primaryKeyPosition: 1 },
                { name: "observed_at", type: "DATETIME" },
                { name: "amount", type: "INTEGER" },
                { name: "state", type: "TEXT" },
            ],
        }] }),
        prepareRead: async query => {
            prepared.push(query)
            options.reject?.(query)
            return fixturePrepareRead(query)
        },
    }, () => ({
        async request(context, tools) {
            requests.push(context)
            contracts.push(Object.keys(tools.tools))
            const last = (context as MockContext).results?.at(-1)
            if (last?.tool === "propose_workspace") return finishDraft(last.ref)
            return steps.shift()
        },
    }))
    const run = (instruction = "查看明细", current?: WorkspaceDocument) =>
        assistant.turn(assistantInput({ instruction, current, datasourceIds: [datasourceId] }), turnOptions)
    return { assistant, requests, contracts, prepared, run }
}

export function readProposal(datasourceId: string, sql: string, components: object[], options: object = {}) {
    return toolCall("propose_workspace", { create: {
        title: "分析", queries: [{ id: "q", datasourceId, sql, ...options }], components,
    } })
}
