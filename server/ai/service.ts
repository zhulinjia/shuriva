import { assertNoTransformCreate } from "../workspaces/transform-policy.js"
import { createTransformPlan } from "./transform-plan.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { TransformTickets } from "./transform-tickets.js"
import { displayScope } from "./display-scope.js"
import { visibleEdits } from "../../shared/recent-edits.js"
import { formatTargets } from "./presentation-plan.js"
import { publicAnalysis, publicChartTime } from "./chart-config.js"
import { availableEdits } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { describeSubview } from "./subview-plan.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { createHash } from "node:crypto"
import type { AssistantBlock, AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { ServiceError } from "../errors.js"
import { Candidates, describeForModel, prepareEditor, publicRecordView, validateEditor } from "./candidates.js"
import { AssistantEvidence } from "./evidence.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import { prepareSources, type GenerationSources } from "./generation-sources.js"
import { runTurn, type TurnOptions, type TurnUsage } from "./turn-loop.js"
import { WORKSPACE_GENERATION_TIMEOUT_MS, type WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools, type RegisteredTool } from "./workspace-tools.js"

export type { TurnOptions } from "./turn-loop.js"

type AssistantDependencies = {
    catalog?: ReadActionCatalog
    transformTickets?: Pick<TransformTickets, "available" | "issue">
    assertTransformRevision?(workspace?: { id: string; revision: number }): void
    assertVersions?(input: AssistantTurn): void
    assertSavedEditor?(editor: Extract<NonNullable<AssistantTurn["editor"]>, { kind: "saved" }>, negotiated: boolean): void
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
        const deadline = performance.now() + WORKSPACE_GENERATION_TIMEOUT_MS
        const { session, onStage } = options
        const assertCurrent = () => {
            options.assertCurrent()
            this.#dependencies.assertVersions?.(input)
        }
        signal.throwIfAborted()
        options.assertCurrent()
        if (input.editor?.kind === "newDraft") assertNoTransformCreate(input.editor.document)
        if (input.editor?.kind === "saved") this.#dependencies.assertSavedEditor?.(input.editor, options.transformProtocol === true)
        onStage?.("configuration")
        assertCurrent()
        const model = this.#selectModel(input.aiModel)
        if (model.modelId) options.onModel?.(model.modelId)
        onStage?.("sources")
        const ids = new Set(input.datasourceIds)
        const { objectRef, pageRef, choices, choicesRef } = input.continuation ?? {}
        const selection = objectRef ? this.#evidence.resolve(session, objectRef, ids)
            : pageRef ? this.#evidence.resolve(session, pageRef, ids, "page") : undefined
        // A table picked in the structure browser narrows access. Authorize it against
        // the current AI projection in prepareSources before constructing any model context.
        const selectedTable = selection?.target ?? input.tableTarget
        // Saved mutation templates are inert admin settings, never assistant input or editable by a model.
        const current = input.editor?.document
        const templates = current?.version === 2 ? current.sqlActions : undefined
        const scopedEditor = input.editor && current?.version === 2 && templates ?
            { ...input.editor, document: { ...current, sqlActions: undefined } } : input.editor
        const editor = prepareEditor(scopedEditor, selectedTable)
        const { count, protectedDraft } = editor
        // A table choice limits metadata access, not the destination of an edit.
        const canInsert = editor.remainder?.version === 2
        const target = count ? { sourceId: count.query.datasourceId, tableName: count.query.table, lookup: count.query.lookup }
            : selectedTable
        const scope = await prepareSources(this.#sources, ids, signal, target, this.#dependencies.catalog)
        if (selection) this.#evidence.assertCurrent(scope, selection)
        const optionsForModel = choices && choicesRef
            ? this.#evidence.resolveChoices(session, choicesRef, choices, ids, scope) : undefined
        const rebind = validateEditor(editor, scope)
        const displayAnchor = () => createHash("sha256").update(JSON.stringify({
            editor: input.editor, model: input.aiModel, selectedTable,
        })).digest("hex")
        const pendingDisplay = optionsForModel?.display
        if (pendingDisplay && pendingDisplay.anchor !== displayAnchor()) throw aiFailure("ai_source_scope_changed")
        const partial = pendingDisplay?.partial
        const history = pendingDisplay ? undefined : input.continuation
        const check = () => {
            signal.throwIfAborted()
            assertCurrent()
            scope.assertScopeCurrent()
        }
        // A previous goal supplies conversational context, never permission to release protected values.
        const candidates = new Candidates(editor, scope, { instruction: input.instruction, goal: history?.goal, clarification: history?.clarification })
        let continuingEdit = input.surface === "edit" && optionsForModel?.editing === true
        const tools = new WorkspaceTools({
            describeSql: !count && scope.bindings.size ? (id, sql) =>
                describeStatement(candidates.evidence.project(scope.bindings), id, sql) : undefined,
            sources: scope.toolSources(),
            getDataset: (id, table) => scope.getDataset(id, table),
            recordAction: (action) => candidates.evidence.recordAction(action),
            recordPage: (...page) => candidates.evidence.recordPage(...page),
            observedColumns: count ? undefined : (id, table) => candidates.evidence.observedColumns(id, table),
            describeWorkspace: protectedDraft.current ? () => count
                ? { component: describeForModel(count.current).components.find(c => c.id === count.component.id), query: count.query, lookupTarget: scope.targetSource(count.query.datasourceId, count.query.table, count.query.lookup).lookupTarget }
                : describeForModel(protectedDraft.current)
                : canInsert ? () => ({ version: 2, queries: [], components: [], insertionOnly: true }) : undefined,
            propose: scope.bindings.size ? (proposal) => {
                continuingEdit = proposal.mode !== "create"
                return candidates.propose(proposal)
            } : undefined,
            signal,
            onEvent: options.onToolEvent,
        }, this.#dependencies.extensions)
        const display = displayScope(count ? undefined : editor.original, history, input.editor?.document)
        const context = {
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
            targetComponentId: input.editor?.targetComponentId,
            selection: selectedTable, page: selection?.page,
        }
        const visible = protectedDraft.current
        // A nested list is part of its owner, never a second top-level editing target.
        const roots = visible?.version === 2 ? visible.components.filter(c => !containingSubview(visible, c)) : []
        const planning = model.planEdit && visible?.version === 2 && !count && !editor.remainder ? {
            capabilities: Object.fromEntries(Object.entries(availableEdits(roots, visible))
                .map(([id, operations]) => {
                    const item = roots.find(c => c.id === id)
                    const enabled = item?.type === "chart" || item?.type === "metric" || item?.type === "count"
                    return [id, [...operations.filter(op => op !== "links"), ...enabled ? ["subview"] : []]]
                })), fields: formatTargets({ ...visible, components: roots }),
            actionBindings: visible.actions?.map(({ id, operation, trigger }) => ({
                actionId: id, targetId: trigger.componentId, operation,
            })),
            recentEdits: !selection && input.editor?.kind === "saved" ? visibleEdits(input.editor, visible) : undefined,
            purpose: "edit_plan", instruction: context.instruction, goal: context.goal, clarification: context.clarification,
            displayRules: display.displayRules,
            pendingDisplay: partial && { targetId: partial.targetId, field: partial.field, missing: partial.conditions ? "result" : "conditions" },
            previousInstruction: context.previousInstruction, question: context.question,
            components: roots.map((item) => ({
                id: item.id, type: item.type, title: item.title, ...(item.type === "chart" && { chartType: item.chartType }),
                ...(item.type === "table" && item.recordView && { recordView: publicRecordView(item.recordView) }),
                ...(item.type === "detail" && item.rowFrom && { rowDetailOf: item.rowFrom.componentId }),
                ...(item.type !== "placeholder" && item.panel && { panel: {
                    id: item.panel.id, title: item.panel.title, mode: item.panel.mode, tab: item.panel.tab,
                } }),
                ...(item.type === "chart" && item.time && { time: publicChartTime(item.time) }),
                ...(item.type === "chart" && item.splitBy && { splitBy: item.splitBy }),
                ...(item.type === "chart" && item.analysis && { analysis: publicAnalysis(item.analysis) }),
                ...((item.type === "chart" || item.type === "count" || item.type === "metric") && !item.subview &&
                    { subview: describeSubview(visible, item.id) }),
            })),
        } : undefined
        const tickets = this.#dependencies.transformTickets
        const candidatePlan = planning && tickets && !pendingDisplay && !rebind.length ? createTransformPlan({
            tickets, scope, model, signal, check, usage, input, options, deadline,
            selectModel: this.#selectModel, assertRevision: this.#dependencies.assertTransformRevision,
        }) : undefined
        const expanded = candidatePlan && { ...planning, transformTargets: candidatePlan.targets }
        const transformPlan = expanded && Buffer.byteLength(JSON.stringify(expanded)) <= 128 * 1024 ? candidatePlan : undefined
        const blocks = await runTurn({
            planning: transformPlan ? expanded : planning, transformPlan, displayRefs: display.refs, pendingDisplay,
            model, tools, context, scope, candidates, evidence: this.#evidence, signal, usage, options, check,
        })
        // Questions from validators and from the model resume through the same
        // scoped reference. Question text is context only, never filter evidence.
        for (const block of blocks) {
            if (block.kind === "draft" && block.document.version === 2) {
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
                block.choicesRef = this.#evidence.bindChoices(session, block.options, scope, block.text, continuingEdit, next)
            }
            if (block.kind === "text" && candidates.displayQuestion) block.privateContext = true
        }
        return blocks
    }
}
