import { assertNoTransformCreate } from "../workspaces/transform-policy.js"
import { localDay } from "../../shared/calendar-days.js"
import { createTransformPlan } from "./transform-plan.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { TransformTickets } from "./transform-tickets.js"
import { displayScope } from "./display-scope.js"
import { planningContext } from "./planning-context.js"
import { fitSubviewContext } from "./subview-plan.js"
import { TurnBudget } from "./model-budget.js"
import { defaultAssistantLimits, type AssistantLimits } from "./assistant-limits.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { createHash } from "node:crypto"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { rootBindings } from "./binding-evidence.js"
import { describeDataset } from "./tools/describe-dataset.js"
import { Candidates, describeForModel, prepareEditor, validateEditor } from "./candidates.js"
import { AssistantEvidence } from "./evidence.js"
import { EvidenceReferences } from "./evidence-references.js"
import { openDialogue, readDialogue, type Dialogue } from "./dialogue.js"
import type { WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { matchesSavedSql, restoreTarget, targetCapabilities } from "./targeted-edit.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { prepareSources, savedSqlKey, type GenerationSources } from "./generation-sources.js"
import { toolRecorder, toolVersion } from "./trace-events.js"
import { runTurn, type TurnOptions } from "./turn-loop.js"
import type { WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools, type RegisteredTool } from "./workspace-tools.js"

export type { TurnOptions } from "./turn-loop.js"

type AssistantDependencies = {
    limits?: AssistantLimits
    catalog?: ReadActionCatalog
    transformTickets?: Pick<TransformTickets, "available" | "issue">
    assertTransformRevision?(workspace?: { id: string; revision: number }): void
    assertVersions?(input: AssistantTurn): void
    assertSavedEditor?(editor: Extract<NonNullable<AssistantTurn["editor"]>, { kind: "saved" }>, negotiated: boolean): WorkspaceDocument
    extensions?: readonly RegisteredTool[]
}

type SelectModel = (selection: AssistantTurn["aiModel"]) => WorkspaceModel

function taskKey(input: AssistantTurn, session: string, evidence: AssistantEvidence, prior?: Dialogue) {
    const { instruction, aiModel, editor, surface } = input
    const continuation = evidence.identity(session, input.continuation)
    const datasourceIds = [...new Set(input.datasourceIds)].sort()
    return createHash("sha256").update(JSON.stringify({
        session, instruction: instruction.trim(), surface, datasourceIds, aiModel, tableTarget: input.tableTarget,
        editor: editor && { ...editor, localRevision: undefined }, continuation,
        dialogue: prior?.turns, interrupted: prior?.interrupted,
    })).digest("hex")
}

export class WorkspaceAssistant {
    readonly #sources: GenerationSources
    readonly #selectModel: SelectModel
    readonly #active = new Set<string>()
    readonly #evidence: AssistantEvidence
    readonly #dialogues = new EvidenceReferences()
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
        const deadline = AbortSignal.any([signal, AbortSignal.timeout((this.#dependencies.limits ?? defaultAssistantLimits).timeoutSeconds * 1000)])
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
        const prior = readDialogue(this.#dialogues, options.session, input)
        if (input.resumeTable) {
            if (!prior?.tableTarget || prior.tableTarget.sourceId !== input.datasourceIds[0]) throw aiFailure("ai_source_scope_changed")
            input = { ...input, tableTarget: prior.tableTarget, resumeTable: undefined }
        }
        const key = taskKey(input, options.session, this.#evidence, prior)
        if (this.#active.has(key)) throw aiFailure("ai_duplicate_turn")
        const budget = new TurnBudget(this.#dependencies.limits)
        const deadline = AbortSignal.timeout(budget.limits.timeoutSeconds * 1000)
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
        this.#active.add(key)
        try {
            return await this.run(input, options, signal, budget, prior)
        } catch (error) {
            if (signal.aborted) throw cancellationFailure(signal)
            throw error
        } finally {
            this.#active.delete(key)
            options.onUsage?.(budget.usage)
        }
    }

    private async run(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, budget: TurnBudget, prior?: Dialogue) {
        const { usage, deadline } = budget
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
        const { scope, editor, pendingDisplay, rebind } = prepared
        const check = () => {
            signal.throwIfAborted()
            if (performance.now() >= deadline) throw aiFailure("ai_timeout")
            assertCurrent()
            scope.assertScopeCurrent()
        }
        // A previous goal supplies conversational context, never permission to release protected values.
        const today = localDay(new Date())
        const dialogue = openDialogue(this.#dialogues, session, input, scope, prior)
        const candidates = new Candidates(editor, scope, {
            instruction: input.instruction,
            filterApproval: prepared.filterApproval,
        })
        const { tools, continuingEdit } = this.createTools(input, options, signal, candidates, prepared, budget)
        const { context, planning, focusedOwner, displayRefs } = modelContext(input, prepared, model, continuingEdit(), today, dialogue, budget.planBytes)
        options.record?.({
            kind: "context", sources: context.sources.length,
            tables: scope.toolSources().reduce((sum, source) => sum + source.tables.length, 0),
            components: editor.protectedDraft.current?.components.length ?? 0,
            recent: planning?.recentEdits?.length ?? 0,
            goal: !!context.goal, previous: !!(context.previousInstruction || context.dialogue), clarification: !!(context.clarification || context.question),
            selected: !!context.selection, toolsVersion: toolVersion(tools.tools),
        })
        const tickets = this.#dependencies.transformTickets
        const candidatePlan = planning && tickets && !pendingDisplay && !rebind.length ? createTransformPlan({
            tickets, scope, model, signal, check, budget, input, options, deadline,
            selectModel: this.#selectModel, assertRevision: this.#dependencies.assertTransformRevision,
        }) : undefined
        const expanded = candidatePlan && { ...planning, transformTargets: candidatePlan.targets }
        const transformPlan = expanded && Buffer.byteLength(JSON.stringify(expanded)) <= budget.planBytes ? candidatePlan : undefined
        let rejected: WorkspaceDraftDiagnostic[] | undefined
        const blocks = await runTurn({
            planning: transformPlan ? expanded : planning, focusedOwner, targetId: editor.projection?.component.id,
            transformPlan, displayRefs, pendingDisplay,
            model, tools, context, scope, candidates, evidence: this.#evidence, signal, deadline, usage, budget, check, lastRejection: () => rejected,
            options: { ...options, onDraftRejected(issues, rule) {
                rejected = [...issues]
                options.onDraftRejected?.(issues, rule)
            } },
        })
        const result = this.deliver(blocks, input, session, prepared, candidates, continuingEdit)
        options.onDialogue?.(dialogue.finish(result, rejected, candidates.task.continuation))
        return result
    }

    private createTools(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, candidates: Candidates, prepared: PreparedScope, budget: TurnBudget) {
        const { editor, scope, optionsForModel } = prepared
        const { count, protectedDraft } = editor
        // A table choice limits metadata access, not the destination of an edit.
        const canInsert = !!editor.remainder
        const apiActions = input.surface === "create" && !input.editor?.document ? scope.apiActions() : []
        const actionOnly = !!protectedDraft.current?.apiActions?.length &&
            !protectedDraft.current.queries.length && input.surface === "edit"
        let continuingEdit = input.surface === "edit" && optionsForModel?.editing === true
        const tools = new WorkspaceTools({
            budget,
            appendTo: () => candidates.task.appendTarget(candidates.editPlan),
            task: candidates.task,
            visibleQueries: !count && !canInsert && protectedDraft.current ? rootBindings(protectedDraft.current).queries : undefined,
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
        const { scope, templates, displayAnchor, editor, pendingDisplay } = prepared
        if (editor.projection) {
            const draft = blocks.find(block => block.kind === "draft")
            if (draft) {
                const result = restoreTarget(editor.projection, draft)
                if (result.kind !== "draft") blocks = [result]
                else draft.document = result.document
            }
        }
        const edit = blocks.find(block => block.kind === "draft")
        if (edit?.mode === "edit" && templates && templates.some(item =>
            !edit.document.queries.some(query => query.datasourceId === item.datasourceId))) {
            blocks = [{ kind: "question", text: "移除该数据源前，请先从 SQL 编辑器中移除对应的操作模板。", options: [] }]
        }
        // Questions from validators and from the model resume through the same
        // scoped reference. Question text is context only, never filter evidence.
        for (const block of blocks) {
            if (block.kind === "draft") {
                delete block.document.sqlActions
                if (block.mode === "edit" && templates) block.document.sqlActions = templates
            }
            if (block.kind === "sql" && input.editor?.kind === "saved") {
                block.workspace = { id: input.editor.workspaceId, revision: input.editor.revision }
            }
            if (block.kind === "question") {
                const next = candidates.displayQuestion ? { anchor: displayAnchor(), ...candidates.displayQuestion } : pendingDisplay
                if (next) block.privateContext = true
                const question = block.privateContext ? undefined : block.text
                const filter = candidates.filterQuestion && !next
                    ? { anchor: prepared.filterAnchor(), digest: candidates.filterQuestion, previous: prepared.filterApproval } : undefined
                block.choicesRef = this.#evidence.bindChoices(session, block.options, scope, question, continuingEdit(), next, filter)
            }
            if (block.kind === "text" && (candidates.displayQuestion || pendingDisplay)) block.privateContext = true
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
    // Only a choice issued by our filter validator can confirm that exact change.
    // A model-authored option, an old goal or ordinary free text conveys no authority.
    const filterAnchor = () => createHash("sha256").update(JSON.stringify([displayAnchor(), input.conversationId])).digest("base64url")
    const pending = optionsForModel?.filter
    if (pending && pending.anchor !== filterAnchor()) throw aiFailure("ai_source_scope_changed")
    const filterApproval = pending && choices?.[0]?.label === input.instruction
        ? [...(pending.previous ?? []), pending.digest] : undefined
    const history = pendingDisplay ? undefined : input.continuation
    return { editor, scope, selectedTable, selection, optionsForModel, rebind, displayAnchor, pendingDisplay, history, templates, filterAnchor, filterApproval }
}

function modelContext(input: AssistantTurn, prepared: PreparedScope, model: WorkspaceModel, continuingEdit: boolean,
    today: string, dialogue: ReturnType<typeof openDialogue>, planBytes: number) {
    const { history, editor, selection, selectedTable, pendingDisplay, scope, rebind, optionsForModel } = prepared
    const { protectedDraft, count } = editor
    const partial = pendingDisplay?.partial
    const canInsert = !!editor.remainder
    const display = displayScope(count ? undefined : editor.original, history, input.editor?.document)
    const previous = display.project(history?.previousInstruction)
    const savedAt = previous?.lastIndexOf("\n上次实际保存：") ?? -1
    const targets = scope.toolSources()
    const [year, month, day] = today.split("-").map(Number)
    const context = {
        calendar: { year, month, day },
        instruction: input.instruction, surface: input.surface, goal: display.project(history?.goal),
        clarification: display.project(history?.clarification),
        previousInstruction: !input.dialogueRef ? previous :
            dialogue.context.dialogue && savedAt >= 0 ? previous?.slice(savedAt + 1) : undefined,
        question: display.project(optionsForModel?.question) ?? (!pendingDisplay ? dialogue.question : undefined),
        ...(!pendingDisplay && dialogue.context),
        ...(continuingEdit && { continuingEdit: true }),
        choices: optionsForModel?.options.length && optionsForModel.options.every((opt) => display.project(opt.label))
            ? optionsForModel.options : undefined,
        sources: scope.scopeSummary(), ...(input.datasourceIds.length === 1 && targets.length === 1 && targets[0]?.tables.length === 1 && { uniqueDataset: true }),
        warnings: scope.modelWarnings, current: !!protectedDraft.current || canInsert,
        restrictedEdit: !!editor.remainder,
        ...(canInsert && { insertion: { placements: ["start", "end"], newQueriesOnly: true } }),
        ...(rebind.length && { rebind }),
        targetComponentId: input.editor?.targetComponentId, componentScope: editor.projection?.context,
        selection: selectedTable, page: selection?.page,
    }
    const visible = protectedDraft.current
    // Give the planner the meaning of fields already projected in a single
    // visible table. This does not register execution evidence or expose rows.
    const boundColumns = () => {
        if (!visible || editor.projection || selection || pendingDisplay || editor.remainder) return
        const { queries } = rootBindings(visible)
        const first = queries[0]
        if (!first || queries.some(q => q.sql || q.lookup || q.api ||
            q.datasourceId !== first.datasourceId || q.table !== first.table)) return
        const page = describeDataset.execute({ sourceId: first.datasourceId, tableName: first.table },
            { getDataset: (id, name) => scope.getDataset(id, name) })
        if (!page.ok || page.data.api) return
        const selected = new Set(queries.flatMap(q => q.fields))
        const columns = page.data.columns.filter(c => selected.has(c.name) && !c.capabilities?.masked &&
            c.capabilities?.read !== false && c.description).map(({ name, type, description }) => ({ name, type, description }))
        if (columns.length && Buffer.byteLength(JSON.stringify(columns)) <= planBytes / 8) return columns
    }
    const planning = model.planEdit && visible && !count && !editor.remainder ? {
        ...planningContext(visible, selection || editor.projection ? undefined : input.editor),
        boundColumns: boundColumns(),
        componentScope: editor.projection?.context,
        purpose: "edit_plan", calendar: context.calendar, instruction: context.instruction, goal: context.goal, clarification: context.clarification,
        displayRules: display.displayRules,
        pendingDisplay: partial && { targetId: partial.targetId, field: partial.field, missing: partial.conditions ? "result" : "conditions" },
        previousInstruction: context.previousInstruction, question: context.question,
        dialogue: context.dialogue, pendingTask: context.pendingTask, previousFailure: context.previousFailure,
    } : undefined
    const focus = planning?.focus
    if (planning && editor.projection) planning.capabilities = targetCapabilities(editor.projection, planning.capabilities)
    if (planning) fitSubviewContext(planning, focus?.ownerId, planBytes)
    return { context, planning, displayRefs: display.refs, focusedOwner: focus?.ownerId }
}
