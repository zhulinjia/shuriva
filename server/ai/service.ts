import { type WorkspaceMemoryService } from "./workspace-memory.js"
import { memoryTools } from "./tools/workspace-memory.js"
import { requiresDraftReview } from "../../shared/schemas/task-progress.js"
import { deliveredProgress, withholdProgress } from "./task-delivery.js"
import { withheldTasks } from "./task-constraints.js"
import { FieldInspections } from "./field-inspections.js"
import { WorkspaceTargets } from "./workspace-targets.js"
import { pendingTask } from "./turn-privacy.js"
import { turnActivity } from "./activity.js"
import { conversationTools } from "./tools/conversation.js"
import { prepareScope, type PreparedScope } from "./turn-scope.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { modelContext, modelHistory } from "./turn-context.js"
import { assertNoTransformCreate } from "../workspaces/transform-policy.js"
import { localDay } from "../../shared/calendar-days.js"
import { createTransformPlan, draftTransforms } from "./transform-plan.js"
import { describeStatement } from "./tools/propose-sql.js"
import type { TransformTickets } from "./transform-tickets.js"
import { TurnBudget } from "./model-budget.js"
import { defaultAssistantLimits, type AssistantLimits } from "./assistant-limits.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { layoutRoot } from "../../shared/workspace-layout.js"
import { taskBlocker, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { WORKSPACE_DOCUMENT_VERSION, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { Candidates } from "./candidates.js"
import { workspaceDescription } from "./candidate-editor.js"
import { AssistantEvidence } from "./evidence.js"
import { DialogueReferences } from "./dialogue-references.js"
import { openDialogue, readDialogue, type Dialogue } from "./dialogue.js"
import type { WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { restoreTarget } from "./targeted-edit.js"
import { aiFailure, cancellationFailure } from "./failure.js"
import type { GenerationSources } from "./generation-sources.js"
import { timedRead, toolRecorder, toolVersion, traceFailure } from "./trace-events.js"
import { runTurn } from "./turn-loop.js"
import { explainFailure } from "./turn-explanation.js"
import { TurnFailures } from "./turn-failures.js"
import type { Turn, TurnOptions } from "./turn-state.js"
import type { WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools, type RegisteredTool } from "./workspace-tools.js"

export type { TurnOptions } from "./turn-state.js"

type AssistantDependencies = {
    memory?: WorkspaceMemoryService
    dialogues?: DialogueReferences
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
        session, resumeTask: input.resumeTask, conversation: input.conversationId, focus: input.focus, instruction: instruction.trim(), surface, datasourceIds, aiModel, tableTarget: input.tableTarget,
        editor: editor && { ...editor, localRevision: undefined }, continuation,
        dialogue: prior?.turns, events: input.events, consultation: input.consultation,
    })).digest("hex")
}

// The server can check a layout tree or a field reference, but cannot see the
// rendered result or confirm the meaning of model-generated labels.
function needsPreview(before: WorkspaceDocument, after: WorkspaceDocument) {
    function labels(component?: WorkspaceDocument["components"][number]) {
        const entries = component?.type === "table" ? component.columns : component?.type === "chart" ? component.series : undefined
        return new Map(entries?.flatMap(({ field, label }) => label ? [[field, label] as const] : []))
    }
    if (!isDeepStrictEqual(layoutRoot(before), layoutRoot(after))) return true
    const prior = new Map(before.components.map(component => [component.id, component]))
    return after.components.some(component => {
        const old = prior.get(component.id)
        return !isDeepStrictEqual(old?.layout, component.layout) || !isDeepStrictEqual(labels(old), labels(component)) ||
            !isDeepStrictEqual(old && "fieldLabels" in old ? old.fieldLabels : undefined,
                "fieldLabels" in component ? component.fieldLabels : undefined)
    })
}

async function checkedProgress(turn: Turn, result: AssistantBlock[], scriptsAvailable: boolean) {
    const resumed = turn.resumed
    let taskProgress = deliveredProgress(turn)
    const allOrNothing = !!(resumed?.allOrNothing || turn.delivery?.allOrNothing)
    const draft = result.find(block => block.kind === "draft")
    const scripts = draft && !allOrNothing && turn.pendingTransforms?.length
        ? draftTransforms(turn, draft.document, scriptsAvailable, taskProgress, turn.candidates.reportTargets(draft)) : undefined
    if (scripts) taskProgress = scripts.progress
    // A checkpoint, deferred script or stated gap cannot be delivered as an atomic result.
    if (allOrNothing && draft && (draft === turn.checkpoint?.draft || turn.pendingTransforms?.length ||
        taskProgress && requiresDraftReview(taskProgress))) {
        const unverified = taskProgress?.items.length
        result = await explainFailure(turn, { withheld: { allOrNothing: true, unverified, interrupted: taskProgress?.interrupted } }, [
            { kind: "question", blocked: "validation", text: "仍有待办或仅有暂存版本，已按要求暂缓整体交付。", options: [],
                ...(turn.privateContext || turn.privateTask ? { privateContext: true } : {}) },
        ])
        taskProgress = withholdProgress(turn, taskProgress)
    }
    const ready = result.find(block => block.kind === "draft")

    const retain = !!(ready && taskProgress && (taskProgress.items.length || resumed && !taskProgress.interrupted))
    return { result, ready, taskProgress, allOrNothing, retain, transformQueue: ready && scripts?.queue }
}

export class WorkspaceAssistant {
    readonly #sources: GenerationSources
    readonly #selectModel: SelectModel
    readonly #active = new Set<string>()
    readonly #evidence: AssistantEvidence
    readonly #dialogues: DialogueReferences
    readonly #dependencies: AssistantDependencies

    constructor(sources: GenerationSources, selectModel: SelectModel, dependencies: AssistantDependencies = {}) {
        this.#dependencies = dependencies
        this.#dialogues = dependencies.dialogues ?? new DialogueReferences()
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
        if (!input.consultation && !input.datasourceIds.length) throw new ServiceError("invalid_input", "请至少选择一个数据源。")
        const prior = readDialogue(this.#dialogues, options.session, input, options.record)
        if (input.dialogueRef && !prior) throw aiFailure("ai_dialogue_unavailable")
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

    private async run(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, budget: TurnBudget, prior?: Dialogue): Promise<AssistantBlock[]> {
        const { usage, deadline } = budget
        const { session, onStage } = options
        const activity = turnActivity(options.record)
        options = { ...options, record: activity.write }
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
        const prepared = await timedRead(options.record, "sources", () =>
            prepareScope(input, session, signal, this.#sources, this.#evidence, this.#dependencies.catalog))
        const { scope, editor, rebind } = prepared
        const memory = this.#dependencies.memory?.open(input, saved, prepared, prior?.tasks?.link)
        if (prior?.tasks?.link && !memory?.allowReminder && !input.consultation) prior = { ...prior, tasks: undefined }
        if (input.resumeTask && !memory?.task) throw aiFailure("ai_dialogue_unavailable")
        scope.traceRead = (phase, read) => timedRead(options.record, phase, read)
        const check = () => {
            signal.throwIfAborted()
            if (performance.now() >= deadline) throw aiFailure("ai_timeout")
            assertCurrent()
            scope.assertScopeCurrent()
            memory?.check()
        }
        const today = localDay(new Date())
        const ruleVersions = memory?.view?.rules.filter(r => r.status === "confirmed").map(r => [r.id, r.revision])
        const rules = ruleVersions?.length ? createHash("sha256").update(JSON.stringify(ruleVersions)).digest("hex") : undefined
        const dialogue = openDialogue(this.#dialogues, session, input, scope, prior,
            saved, editor.protectedDraft.current, prepared.standaloneOnly, prepared.displayAnchor(), rules)
        const candidates = new Candidates(editor, scope, {
            filterApproval: prepared.filterApproval,
        })
        const resumed = memory?.task
        if (resumed) {
            dialogue.context.taskRevision = resumed.revision
            dialogue.context.taskProgress = resumed.progress
        }
        const history = modelHistory(dialogue.context, budget.planBytes)
        const limit = Math.min(budget.limits.toolOutputBytes, Math.floor(budget.planBytes / 3))
        const historyTools = input.consultation ? [] : conversationTools(dialogue, limit, !!history.taskProgressPage)
        const longTerm = memoryTools(input, scope, memory, limit)
        historyTools.push(...longTerm.tools)
        Object.assign(history, longTerm.context)
        const { tools, continuingEdit, inspections, workspaceTargets } = this.createTools(input, options, signal, candidates, prepared, budget, historyTools)
        const { context, planning } = modelContext(input, prepared, continuingEdit(), today,
            { ...dialogue, context: history }, budget.planBytes, activity.describe)
        options.record?.({
            kind: "context", sources: context.sources.length,
            ...(resumed && { resumed: true }),
            ...(longTerm.context?.workspaceRules && { rules: longTerm.context.workspaceRules.total }),
            tables: scope.toolSources().reduce((sum, source) => sum + source.tables.length, 0),
            components: editor.protectedDraft.current?.components.length ?? 0,
            recent: planning?.recentEdits?.length || (planning?.lastSavedEdit ? 1 : 0),
            goal: !!context.dialogue?.some(t => t.user), previous: !!context.dialogue, clarification: !!context.question,
            selected: !!context.selection, toolsVersion: toolVersion(tools.tools),
        })
        const tickets = this.#dependencies.transformTickets
        const transformPlan = planning && tickets && !rebind.length ? createTransformPlan({
            tickets, scope, model, signal, check, budget, input, options, deadline, inspections,
            queue: dialogue.transformQueue,
            intents: input.conversationId ? this.#dialogues.transformIntents : undefined,
            intentRefs: dialogue.transformIntents?.refs,
            selectModel: this.#selectModel, assertRevision: this.#dependencies.assertTransformRevision,
        }) : undefined
        const preview = workspaceTargets.prepare(inspections?.directory, transformPlan?.targets, budget.planBytes)
        let rejected: WorkspaceDraftDiagnostic[] | undefined
        const turn: Turn = {
            workingMemory: dialogue.workingMemory,
            receipts: activity.receipts,
            failures: new TurnFailures(),
            priorTaskProgress: dialogue.context.taskProgress, resumed, taskProgress: resumed?.progress,
            planning: planning && { ...planning, ...preview.planning,
                ...(transformPlan?.reminders?.length && { transformQueue: transformPlan.reminders }) },
            targetId: editor.projection?.component.id ?? editor.count?.component.id,
            transformPlan, inspections,
            model, tools, context: { ...context, ...preview.context }, scope, candidates, evidence: this.#evidence, signal, deadline, usage, budget, check,
            options: { ...options, onDraftRejected(issues, rule, detail) {
                rejected = [...issues]
                options.onDraftRejected?.(issues, rule, detail)
            } },
        }
        let delivery: Awaited<ReturnType<typeof checkedProgress>>
        try {
            let blocks: AssistantBlock[]
            if (prepared.declinedFilter) {
                check()
                blocks = [{ kind: "text", refs: [], text: "已保留原筛选条件，本次没有应用修改。" }]
            } else blocks = await runTurn(turn)
            const delivered = this.deliver(blocks, input, session, prepared, turn, continuingEdit)
            delivery = await checkedProgress(turn, delivered,
                !!(tickets?.available && options.transformProtocol && options.onProposal && !rebind.length))
        } catch (error) {
            if (!signal.aborted || signal.reason?.name === "TimeoutError") {
                options.onDialogue?.(dialogue.finish([], rejected, {
                    pending: pendingTask(turn), atomic: withheldTasks(turn),
                    error: traceFailure(error), issue: turn.failures.primary?.code, activity: activity.items, privateContext: !!turn.privateContext || !!turn.privateTask,
                }))
            }
            throw error
        } finally {
            options.onActivity?.(activity.items)
        }
        const { result, ready, taskProgress, allOrNothing, retain } = delivery
        // A fallback or an atomic result withheld at the last gate cannot
        // count as a corrected submission. This is technical acceptance only.
        if (usage.repair === "attempted" && (ready && ready !== turn.checkpoint?.draft ||
            result.some(block => block.kind === "sql"))) usage.repair = "accepted"
        const proposed = transformPlan?.followUp?.()
        memory?.check()
        const allowed = !turn.privateContext && !turn.privateTask && !inspections?.active && !inspections?.dictionaries.proposal
        const taskReceipt = allowed && ready && taskProgress && retain
            ? memory?.issue(session, ready.mode, ready.document, taskProgress, allOrNothing) : undefined
        const ruleProposals = allowed ? longTerm.proposals?.() : undefined
        const blocker = taskBlocker(result)
        const reference = dialogue.finish(result, blocker ? rejected : undefined, {
            pending: pendingTask(turn),
            atomic: !ready && allowed ? withheldTasks(turn, taskProgress) : undefined,
            activity: activity.items, privateContext: !!turn.privateContext || !!turn.privateTask, taskLink: memory?.taskLink,
            taskProgress,
            publicTaskProgress: turn.privateContext ? turn.publicTaskProgress : undefined,
            transformQueue: proposed?.queue ?? delivery.transformQueue,
            intentRefs: transformPlan?.intentRefs,
            issue: blocker ? turn.failures.primary?.code : undefined,
        })
        options.onDialogue?.(reference)
        options.onTranscript?.(dialogue.transcript)
        const notices = [...scope.warnings]
        if (memory && retain && !taskReceipt)
            notices.push("当前任务含受限内容或来源范围尚未核实，本轮进度无法随工作台保存。")
        if (prepared.standaloneOnly) notices.push("当前范围无法核实工作台的全部查询。本轮仅支持独立查询，不能修改工作台。请核对所选数据源、读取权限和接口授权。")
        const partial = !!notices.length
        // A provider interruption is independent of source availability.
        // The editor shows notices before review and withholds draft prose.
        if (ready && turn.modelInterruption) notices.push("系统诊断 · " + turn.modelInterruption)
        const review = dialogue.reviewEdit || turn.recovery || (taskProgress && requiresDraftReview(taskProgress)) || ready && ready === turn.checkpoint?.draft || turn.modelInterruption
        const reviewEdit = ready?.mode === "edit" && (!!review || !!input.editor && needsPreview(input.editor.document, ready.document))
        options.onFeedback?.({
            ...(taskReceipt && { taskReceipt }), ...(ruleProposals?.length && { ruleProposals }),
            ...(inspections?.dictionaries.proposal && { dictionaryProposal: inspections.dictionaries.proposal }),
            action: blocker === "turn_limit" ? "retry" : "none", ...(partial && { partial: true }), notices, ...(taskProgress && { taskProgress }),
            ...(proposed && { taskProgress: proposed.progress }),
            ...(reviewEdit && { reviewEdit: true }),
        })
        options.journal?.outcome(turn, { blocker, partial, notices, reviewEdit, draft: !!ready,
            systemFacts: result.flatMap(block => (block.kind === "text" || block.kind === "question") &&
                !block.privateContext && block.systemFacts ? [block.systemFacts] : [])[0],
            taskProgress: proposed?.progress ?? taskProgress, delivery: turn.delivery }, ready?.document)
        return result
    }

    private createTools(input: AssistantTurn, options: TurnOptions, signal: AbortSignal, candidates: Candidates, prepared: PreparedScope, budget: TurnBudget, history: RegisteredTool[]) {
        const { editor, scope, optionsForModel, standaloneOnly } = prepared
        const { count, protectedDraft } = editor
        // A table choice limits metadata access, not the destination of an edit.
        const canInsert = !!editor.remainder
        const apiActions = input.surface === "create" && !input.editor?.document ? scope.apiActions() : []
        const actionOnly = !!protectedDraft.current?.apiActions?.length &&
            !protectedDraft.current.queries.length && input.surface === "edit"
        let continuingEdit = input.surface === "edit" && optionsForModel?.editing === true
        const creating = input.surface === "create" && !input.editor && !scope.target?.componentQuery
        const inspections = (!editor.original && (!creating || !scope.hasInspectionFields)) || standaloneOnly || input.consultation || count || canInsert || prepared.rebind.length ? undefined :
            new FieldInspections(scope, editor.original, input.editor?.document)
        const workspaceTargets = new WorkspaceTargets()
        const tools: WorkspaceTools = new WorkspaceTools({
            budget, workspaceTargets, standaloneOnly, componentOnly: !!editor.projection, partialEdit: canInsert && !!protectedDraft.current,
            consultation: input.consultation, history,
            selectedSourceId: scope.target?.sourceId ?? (input.datasourceIds.length === 1 ? input.datasourceIds[0] : undefined),
            countTargetId: count?.component.id,
            target: count ? "count" : canInsert ? "insert" : protectedDraft.current ? "edit" : "new",
            describeSql: !editor.projection && [...scope.bindings.values()].some(source => !isApiEngine(source.engine)) ? (id, sql, parameters) =>
                describeStatement(candidates.evidence.forStatement(scope.bindings, sql), id, sql, parameters) : undefined,
            sources: scope.toolSources(),
            apiActions,
            recordApiAction: (id, op, revision) => candidates.evidence.recordApiAction(id, op, revision),
            getDataset: (id, table) => scope.getDataset(id, table),
            inspectionTarget: inspections?.creation ? (id, table, field, preview) => inspections.sourceRef(id, table, field, preview) : undefined,
            recordAction: (action) => candidates.evidence.recordAction(action),
            recordPage: (...page) => candidates.evidence.recordPage(...page),
            describeWorkspace: protectedDraft.current ? (queryId?: string, remainingBytes = budget.limits.toolOutputBytes, layoutNodeId?: string, cursor?: number) =>
                workspaceDescription(protectedDraft.current, !!count, remainingBytes, queryId, layoutNodeId, cursor)
                : canInsert ? () => ({ version: WORKSPACE_DOCUMENT_VERSION, queries: [], components: [], insertionOnly: true }) : undefined,
            propose: !standaloneOnly && (scope.bindings.size || apiActions.length || actionOnly) ? (proposal, staged) => {
                continuingEdit = proposal.mode !== "create"
                return candidates.propose(proposal, staged)
            } : undefined,
            signal,
            onEvent: options.onToolEvent,
            trace: options.record && toolRecorder(options.record, () => tools.presentedProposal,
                id => protectedDraft.current?.components.find(c => c.id === id)?.type),
        }, [...inspections?.tools() ?? [], ...this.#dependencies.extensions ?? []])
        return { tools, inspections, workspaceTargets, continuingEdit: () => continuingEdit }
    }

    private deliver(blocks: AssistantBlock[], input: AssistantTurn, session: string, prepared: PreparedScope,
        turn: Turn, continuingEdit: () => boolean): AssistantBlock[] {
        const { candidates } = turn
        const { scope, templates, editor } = prepared
        if (editor.projection) {
            const draft = blocks.find(block => block.kind === "draft")
            if (draft) {
                const result = restoreTarget(editor.projection, draft, candidates.boundEdits, scope.bindings)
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
            if (block.kind === "sql" && !prepared.standaloneOnly && input.editor?.kind === "saved") {
                block.workspace = { id: input.editor.workspaceId, revision: input.editor.revision }
            }
            if ((block.kind === "question" || block.kind === "text") &&
                (turn.privateContext || turn.privateTask)) block.privateContext = true
            if (block.kind === "question") {
                const question = block.privateContext ? undefined : block.text
                const filter = candidates.filterQuestion && !block.privateContext
                    ? { anchor: prepared.filterAnchor(), digest: candidates.filterQuestion, previous: prepared.filterApproval } : undefined
                for (const option of block.options) if (option.ref) {
                    const target = this.#evidence.resolve(session, option.ref, new Set(input.datasourceIds)).target
                    if (target) option.focus = { sourceId: target.sourceId, tableName: target.tableName }
                }
                if (block.options.length) block.choicesRef = this.#evidence.bindChoices(session, block.options, scope, question, continuingEdit(), filter,
                    input.editor?.targetComponentId, input.conversationId, input.editor?.kind === "saved" ? input.editor.workspaceId : undefined)
            }
        }
        return blocks
    }
}
