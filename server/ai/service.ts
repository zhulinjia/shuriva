import { assertNoTransformCreate } from "../workspaces/transform-policy.js"
import { localDay } from "../../shared/calendar-days.js"
import { createTransformPlan } from "./transform-plan.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { TransformTickets } from "./transform-tickets.js"
import { displayScope } from "./display-scope.js"
import { planningContext } from "./planning-context.js"
import { fitSubviewContext } from "./subview-plan.js"
import { PLAN_BYTES } from "./model-budget.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { createHash } from "node:crypto"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { Candidates, describeForModel, prepareEditor, validateEditor } from "./candidates.js"
import { AssistantEvidence } from "./evidence.js"
import { matchesSavedSql, restoreTarget, targetCapabilities } from "./targeted-edit.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { prepareSources, savedSqlKey, type GenerationSources } from "./generation-sources.js"
import { toolRecorder, toolVersion } from "./trace-events.js"
import { runTurn, type TurnOptions, type TurnUsage } from "./turn-loop.js"
import { WORKSPACE_GENERATION_TIMEOUT_MS, type WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools, type RegisteredTool } from "./workspace-tools.js"

export type { TurnOptions } from "./turn-loop.js"

type AssistantDependencies = {
    catalog?: ReadActionCatalog
    transformTickets?: Pick<TransformTickets, "available" | "issue">
    assertTransformRevision?(workspace?: { id: string; revision: number }): void
    assertVersions?(input: AssistantTurn): void
    assertSavedEditor?(editor: Extract<NonNullable<AssistantTurn["editor"]>, { kind: "saved" }>, negotiated: boolean): WorkspaceDocument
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
        if (!input.datasourceIds.length) throw new ServiceError("invalid_input", "请至少选择一个数据源。")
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
        const deadline = performance.now() + WORKSPACE_GENERATION_TIMEOUT_MS
        const { session, onStage } = options
        const assertCurrent = () => {
            options.assertCurrent()
            this.#dependencies.assertVersions?.(input)
        }
        signal.throwIfAborted()
        options.assertCurrent()
        if (input.editor?.kind === "newDraft") assertNoTransformCreate(input.editor.document)
        const saved = input.editor?.kind === "saved"
            ? this.#dependencies.assertSavedEditor?.(input.editor, options.transformProtocol === true) : undefined
        onStage?.("configuration")
        assertCurrent()
        const model = this.#selectModel(input.aiModel)
        if (model.modelId) options.onModel?.(model.modelId)
        onStage?.("sources")
        const prepared = await prepareScope(input, session, signal, this.#sources, this.#evidence, this.#dependencies.catalog, saved)
        const { history, scope, editor, pendingDisplay, rebind } = prepared
        const check = () => {
            signal.throwIfAborted()
            assertCurrent()
            scope.assertScopeCurrent()
        }
        // A previous goal supplies conversational context, never permission to release protected values.
        const today = localDay(new Date())
        const candidates = new Candidates(editor, scope, { instruction: input.instruction, goal: history?.goal, clarification: history?.clarification, today })
        const { tools, continuingEdit } = this.createTools(input, options, signal, candidates, prepared)
        const { context, planning, focusedOwner, displayRefs } = modelContext(input, prepared, model, continuingEdit(), today)
        options.record?.({
            kind: "context", sources: context.sources.length,
            tables: scope.toolSources().reduce((sum, source) => sum + source.tables.length, 0),
            components: editor.protectedDraft.current?.components.length ?? 0,
            recent: planning?.recentEdits?.length ?? 0,
            goal: !!context.goal, previous: !!context.previousInstruction, clarification: !!(context.clarification || context.question),
            selected: !!context.selection, toolsVersion: toolVersion(tools.tools),
        })
        const tickets = this.#dependencies.transformTickets
        const candidatePlan = planning && tickets && !pendingDisplay && !rebind.length ? createTransformPlan({
            tickets, scope, model, signal, check, usage, input, options, deadline,
            selectModel: this.#selectModel, assertRevision: this.#dependencies.assertTransformRevision,
        }) : undefined
        const expanded = candidatePlan && { ...planning, transformTargets: candidatePlan.targets }
        const transformPlan = expanded && Buffer.byteLength(JSON.stringify(expanded)) <= PLAN_BYTES ? candidatePlan : undefined
        const blocks = await runTurn({
            planning: transformPlan ? expanded : planning, focusedOwner, targetId: editor.projection?.component.id,
            transformPlan, displayRefs, pendingDisplay,
            model, tools, context, scope, candidates, evidence: this.#evidence, signal, usage, options, check,
        })
        return this.deliver(blocks, input, session, prepared, candidates, continuingEdit)
    }

    private createTools(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, candidates: Candidates, prepared: PreparedScope) {
        const { editor, scope, optionsForModel } = prepared
        const { count, protectedDraft } = editor
        // A table choice limits metadata access, not the destination of an edit.
        const canInsert = !!editor.remainder
        const apiActions = input.surface === "create" && !input.editor?.document ? scope.apiActions() : []
        const actionOnly = !!protectedDraft.current?.apiActions?.length &&
            !protectedDraft.current.queries.length && input.surface === "edit"
        let continuingEdit = input.surface === "edit" && optionsForModel?.editing === true
        const tools = new WorkspaceTools({
            selectedSourceId: scope.target?.sourceId ?? (input.datasourceIds.length === 1 ? input.datasourceIds[0] : undefined),
            target: count ? "count" : canInsert ? "insert" : protectedDraft.current ? "edit" : "new",
            describeSql: !editor.projection && [...scope.bindings.values()].some(source => !isApiEngine(source.engine)) ? (id, sql) =>
                describeStatement(candidates.evidence.project(scope.bindings), id, sql) : undefined,
            sources: scope.toolSources(),
            apiActions,
            recordApiAction: (id, op, revision) => candidates.evidence.recordApiAction(id, op, revision),
            getDataset: (id, table) => scope.getDataset(id, table),
            recordAction: (action) => candidates.evidence.recordAction(action),
            recordPage: (...page) => candidates.evidence.recordPage(...page),
            observedColumns: count || !scope.bindings.size ? undefined : (id, table) => candidates.evidence.observedColumns(id, table),
            describeWorkspace: protectedDraft.current ? () => {
                const visible = describeForModel(protectedDraft.current)
                if (!count) return visible
                const { datasourceId, table, lookup } = count.query
                return { component: visible.components[0], query: visible.queries[0],
                    lookupTarget: scope.targetSource(datasourceId, table, lookup).lookupTarget }
            }
                : canInsert ? () => ({ version: WORKSPACE_DOCUMENT_VERSION, queries: [], components: [], insertionOnly: true }) : undefined,
            propose: scope.bindings.size || apiActions.length || actionOnly ? (proposal) => {
                continuingEdit = proposal.mode !== "create"
                return candidates.propose(proposal)
            } : undefined,
            signal,
            onEvent: options.onToolEvent,
            trace: options.record && toolRecorder(options.record),
        }, this.#dependencies.extensions)
        return { tools, continuingEdit: () => continuingEdit }
    }

    private deliver(blocks: AssistantBlock[], input: AssistantTurn, session: string, prepared: PreparedScope,
        candidates: Candidates, continuingEdit: () => boolean): AssistantBlock[] {
        const { scope, templates, displayAnchor, editor } = prepared
        if (editor.projection) {
            const draft = blocks.find(block => block.kind === "draft")
            if (draft) {
                const result = restoreTarget(editor.projection, draft)
                if (result.kind !== "draft") return [result]
                draft.document = result.document
            }
        }
        // Questions from validators and from the model resume through the same
        // scoped reference. Question text is context only, never filter evidence.
        for (const block of blocks) {
            if (block.kind === "draft") {
                delete block.document.sqlActions
                if (block.mode === "edit" && templates) {
                    if (templates.some(item => !block.document.queries.some(query => query.datasourceId === item.datasourceId))) {
                        return [{ kind: "question" as const, text: "移除该数据源前，请先从 SQL 编辑器中移除对应的操作模板。", options: [] }]
                    }
                    block.document.sqlActions = templates
                }
            }
            if (block.kind === "sql" && input.editor?.kind === "saved") {
                block.workspace = { id: input.editor.workspaceId, revision: input.editor.revision }
            }
            if (block.kind === "question") {
                const next = candidates.displayQuestion && { anchor: displayAnchor(), ...candidates.displayQuestion }
                if (next) block.privateContext = true
                block.choicesRef = this.#evidence.bindChoices(session, block.options, scope, block.text, continuingEdit(), next)
            }
            if (block.kind === "text" && candidates.displayQuestion) block.privateContext = true
        }
        return blocks
    }
}

type PreparedScope = Awaited<ReturnType<typeof prepareScope>>

async function prepareScope(input: AssistantTurn, session: string, signal: AbortSignal, sources: GenerationSources,
        evidence: AssistantEvidence, catalog?: ReadActionCatalog, saved?: WorkspaceDocument) {
    const ids = new Set(input.datasourceIds)
    const { objectRef, pageRef, choices, choicesRef } = input.continuation ?? {}
    const selection = objectRef ? evidence.resolve(session, objectRef, ids)
        : pageRef ? evidence.resolve(session, pageRef, ids, "page") : undefined
    // A table picked in the structure browser narrows access. Authorize it against
    // the current AI projection in prepareSources before constructing any model context.
    const selectedTable = selection?.target ?? input.tableTarget
    // Saved mutation templates are inert admin settings, never assistant input or editable by a model.
    const current = input.editor?.document
    const templates = current?.sqlActions
    const scopedEditor = input.editor && current && templates ?
        { ...input.editor, document: { ...current, sqlActions: undefined } } : input.editor
    const editor = prepareEditor(scopedEditor, selectedTable)
    const query = editor.projection?.query
    const target = query ? { sourceId: query.datasourceId, tableName: query.table, lookup: query.lookup,
        ...(editor.projection && matchesSavedSql(editor.projection, saved) && { sqlKey: savedSqlKey(query) }) }
        : selectedTable
    const scope = await prepareSources(sources, ids, signal, target, catalog)
    if (selection) evidence.assertCurrent(scope, selection)
    const optionsForModel = choices && choicesRef
        ? evidence.resolveChoices(session, choicesRef, choices, ids, scope) : undefined
    const rebind = validateEditor(editor, scope)
    const displayAnchor = () => createHash("sha256").update(JSON.stringify({
        editor: input.editor, model: input.aiModel, selectedTable,
    })).digest("hex")
    const pendingDisplay = optionsForModel?.display
    if (pendingDisplay && pendingDisplay.anchor !== displayAnchor()) throw aiFailure("ai_source_scope_changed")
    const history = pendingDisplay ? undefined : input.continuation
    return { editor, scope, selectedTable, selection, optionsForModel, rebind, displayAnchor, pendingDisplay, history, templates }
}

function modelContext(input: AssistantTurn, prepared: PreparedScope, model: WorkspaceModel, continuingEdit: boolean, today: string) {
    const { history, editor, selection, selectedTable, pendingDisplay, scope, rebind, optionsForModel } = prepared
    const { protectedDraft, count } = editor
    const partial = pendingDisplay?.partial
    const canInsert = !!editor.remainder
    const display = displayScope(count ? undefined : editor.original, history, input.editor?.document)
    const [year, month, day] = today.split("-").map(Number)
    const context = {
        calendar: { year, month, day },
        instruction: input.instruction, surface: input.surface, goal: display.project(history?.goal),
        clarification: display.project(history?.clarification),
        previousInstruction: display.project(history?.previousInstruction),
        question: display.project(optionsForModel?.question),
        ...(continuingEdit && { continuingEdit: true }),
        choices: optionsForModel?.options.length && optionsForModel.options.every((opt) => display.project(opt.label))
            ? optionsForModel.options : undefined,
        sources: scope.scopeSummary(), warnings: scope.modelWarnings, current: !!protectedDraft.current || canInsert,
        restrictedEdit: !!editor.remainder,
        ...(canInsert && { insertion: { placements: ["start", "end"], newQueriesOnly: true } }),
        ...(rebind.length && { rebind }),
        targetComponentId: input.editor?.targetComponentId, componentScope: editor.projection?.context,
        selection: selectedTable, page: selection?.page,
    }
    const visible = protectedDraft.current
    const planning = model.planEdit && visible && !count && !editor.remainder ? {
        ...planningContext(visible, selection || editor.projection ? undefined : input.editor),
        componentScope: editor.projection?.context,
        purpose: "edit_plan", instruction: context.instruction, goal: context.goal, clarification: context.clarification,
        displayRules: display.displayRules,
        pendingDisplay: partial && { targetId: partial.targetId, field: partial.field, missing: partial.conditions ? "result" : "conditions" },
        previousInstruction: context.previousInstruction, question: context.question,
    } : undefined
    const focus = planning?.focus
    if (planning && editor.projection) planning.capabilities = targetCapabilities(editor.projection, planning.capabilities)
    if (planning) fitSubviewContext(planning, focus?.ownerId)
    return { context, planning, displayRefs: display.refs, focusedOwner: focus?.ownerId }
}
