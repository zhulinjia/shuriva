import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { createHash } from "node:crypto"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { Candidates, describeForModel, prepareEditor, validateEditor } from "./candidates.js"
import { AssistantEvidence } from "./evidence.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { prepareSources, type GenerationSources } from "./generation-sources.js"
import { runTurn, type TurnOptions, type TurnUsage } from "./turn-loop.js"
import { WORKSPACE_GENERATION_TIMEOUT_MS, type WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools, type RegisteredTool } from "./workspace-tools.js"

export type { TurnOptions } from "./turn-loop.js"

type AssistantDependencies = {
    catalog?: ReadActionCatalog
    assertVersions?(input: AssistantTurn): void
    extensions?: readonly RegisteredTool[]
}

type SelectModel = (selection: AssistantTurn["aiModel"]) => WorkspaceModel

function taskKey(input: AssistantTurn, session: string, evidence: AssistantEvidence) {
    const { instruction, aiModel, editor, surface } = input
    const continuation = evidence.identity(session, input.continuation)
    const datasourceIds = [...new Set(input.datasourceIds)].sort()
    return createHash("sha256").update(JSON.stringify({
        session, instruction: instruction.trim(), surface, datasourceIds, aiModel, tableTarget: input.tableTarget,
        editor: editor && { ...editor, localRevision: undefined }, continuation,
    })).digest("hex")
}

export class WorkspaceAssistant {
    readonly #sources: GenerationSources
    readonly #selectModel: SelectModel
    readonly #active = new Set<string>()
    readonly #evidence: AssistantEvidence
    readonly #dependencies: AssistantDependencies

    constructor(sources: GenerationSources, selectModel: SelectModel, dependencies: AssistantDependencies = {}) {
        this.#dependencies = dependencies
        this.#sources = sources
        this.#selectModel = selectModel
        this.#evidence = new AssistantEvidence(sources, dependencies.catalog)
    }

    async evidencePage(session: string, pageRef: string, signal: AbortSignal, authenticated: () => boolean) {
        const check = () => {
            if (!session || !authenticated()) throw new ServiceError("unauthorized", "登录已失效，请重新登录。")
        }
        check()
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(WORKSPACE_GENERATION_TIMEOUT_MS)])
        try {
            const block = await this.#evidence.page(session, pageRef, deadline)
            check()
            return block
        } catch (error) {
            if (deadline.aborted) throw cancellationFailure(deadline)
            throw error
        }
    }

    async turn(input: AssistantTurn, options: TurnOptions): Promise<AssistantBlock[]> {
        const key = taskKey(input, options.session, this.#evidence)
        if (this.#active.has(key)) throw aiFailure("ai_duplicate_turn")
        this.#active.add(key)
        const deadline = AbortSignal.timeout(WORKSPACE_GENERATION_TIMEOUT_MS)
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
        const usage: TurnUsage = { requests: 0, bytes: 0, repair: "none" }
        try {
            return await this.run(input, options, signal, usage)
        } catch (error) {
            if (signal.aborted) throw cancellationFailure(signal)
            throw error
        } finally {
            this.#active.delete(key)
            options.onUsage?.(usage)
        }
    }

    private async run(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, usage: TurnUsage) {
        const { session, onStage } = options
        const assertCurrent = () => {
            options.assertCurrent()
            this.#dependencies.assertVersions?.(input)
        }
        signal.throwIfAborted()
        onStage?.("configuration")
        assertCurrent()
        const model = this.#selectModel(input.aiModel)
        if (model.modelId) options.onModel?.(model.modelId)
        onStage?.("sources")
        const ids = new Set(input.datasourceIds)
        const { objectRef, pageRef, goal, choices, choicesRef } = input.continuation ?? {}
        const selection = objectRef ? this.#evidence.resolve(session, objectRef, ids)
            : pageRef ? this.#evidence.resolve(session, pageRef, ids, "page") : undefined
        // A table picked in the structure browser narrows access. Authorize it against
        // the current AI projection in prepareSources before constructing any model context.
        const selectedTable = selection?.target ?? input.tableTarget
        const editor = prepareEditor(input.editor, selectedTable)
        const { count, protectedDraft } = editor
        const target = count ? { sourceId: count.query.datasourceId, tableName: count.query.table, lookup: count.query.lookup }
            : selectedTable
        const scope = await prepareSources(this.#sources, ids, signal, target, this.#dependencies.catalog)
        if (selection) this.#evidence.assertCurrent(scope, selection)
        const optionsForModel = choices && choicesRef
            ? this.#evidence.resolveChoices(session, choicesRef, choices, ids, scope) : undefined
        const rebind = validateEditor(editor, scope)
        const check = () => {
            signal.throwIfAborted()
            assertCurrent()
            scope.assertScopeCurrent()
        }
        // A previous goal supplies conversational context, never permission to release protected values.
        const candidates = new Candidates(editor, scope, { instruction: input.instruction, goal, clarification: input.continuation?.clarification })
        const tools = new WorkspaceTools({
            sources: scope.toolSources(),
            getDataset: (id, table) => scope.getDataset(id, table),
            recordAction: (action) => candidates.evidence.recordAction(action),
            recordPage: (...page) => candidates.evidence.recordPage(...page),
            observedColumns: count ? undefined : (id, table) => candidates.evidence.observedColumns(id, table),
            describeWorkspace: protectedDraft.current ? () => count
                ? { component: count.component, query: count.query, lookupTarget: scope.targetSource(count.query.datasourceId, count.query.table, count.query.lookup).lookupTarget }
                : describeForModel(protectedDraft.current) : undefined,
            propose: scope.bindings.size ? (proposal) => candidates.propose(proposal) : undefined,
            signal,
            onEvent: options.onToolEvent,
        }, this.#dependencies.extensions)
        const context = {
            instruction: input.instruction, surface: input.surface, goal, clarification: input.continuation?.clarification,
            sources: scope.scopeSummary(), warnings: scope.modelWarnings, choices: optionsForModel, current: !!protectedDraft.current,
            restrictedEdit: !!editor.remainder,
            ...(rebind.length && { rebind }),
            targetComponentId: input.editor?.targetComponentId,
            selection: selectedTable, page: selection?.page,
        }
        return runTurn({
            model, tools, context, scope, candidates, evidence: this.#evidence, signal, usage, options, check,
        })
    }
}
