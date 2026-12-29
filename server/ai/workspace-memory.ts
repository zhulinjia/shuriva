import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { stableDocumentJson } from "../../shared/document-json.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { MAX_TASK_ITEMS, hasRemainingTasks, taskProgressSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { maxWorkspaceRules, maxWorkspaceTasks, type MemoryChange, type RuleContent, type SavedTask, type WorkspaceMemory } from "../../shared/schemas/workspace-memory.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { ServiceError } from "../errors.js"
import type { Storage } from "../storage.js"
import type { WorkspaceStore } from "../workspaces/store.js"
import { prepareEditor, validateEditor } from "./candidate-editor.js"
import { prepareSources, type GenerationScope, type GenerationSources } from "./generation-sources.js"
import {
    propagateReview,
    publicDescription,
    publicProgress,
    reconcile,
    ruleBinding,
    taskChecks,
    visibleRule,
    visibleTask,
} from "./memory-projection.js"
import { storedMemorySchema, type StoredMemory } from "./schemas/workspace-memory.js"
import type { PreparedScope } from "./turn-scope.js"

function conflict(): never {
    throw new ServiceError("conflict", "工作台、制作进度或规则已变化，请重新读取后再试。", "workspace_revision_conflict")
}
function invalid(message: string): never {
    throw new ServiceError("invalid_input", message)
}

type Base = { id: string; revision: number; memoryRevision: number }
type Receipt = {
    session: string
    expires: number
    fingerprint: string
    base?: Base
    task: StoredMemory["tasks"][number]
    validate: ReturnType<GenerationScope["deferredValidation"]>
}

function project(stored: StoredMemory, document: WorkspaceDocument, workspaceRevision: number, scope?: GenerationScope): WorkspaceMemory {
    const tasks = stored.tasks.flatMap((t) => visibleTask(t, document, scope) ?? [])
    const rules = stored.rules.flatMap((r) => visibleRule(r, document, scope) ?? [])
    for (const r of rules)
        if (r.overrides && !rules.some((parent) => parent.id === r.overrides && parent.status === "confirmed")) r.status = "needs_review"
    return {
        workspaceRevision,
        memoryRevision: stored.revision,
        tasks,
        rules,
        restrictedRules: stored.rules.length - rules.length,
        restrictedTasks: stored.tasks.length - tasks.length,
    }
}

export function confirmable(rule: RuleContent, document: WorkspaceDocument, scope: GenerationScope) {
    const safe = publicDescription(document)
    const bound = ruleBinding(document, rule)
    const stamp = bound && scope.memoryStamp(bound.sourceIds)
    if (!stamp || !safe(rule.title) || !safe(rule.requirement)) return
    return { ...bound, stamp }
}

function changeRule(
    state: StoredMemory,
    view: WorkspaceMemory,
    change: Extract<MemoryChange, { action: "rule" | "saveRule" }>,
    document: WorkspaceDocument,
    scope?: GenerationScope,
) {
    const ref = change.action === "rule" ? change : change.replace
    const prior = ref && state.rules.find((r) => r.id === ref.id && r.revision === ref.revision)
    if (ref && (!prior || !view.rules.some((r) => r.id === ref.id))) conflict()
    if (change.action === "rule" && prior && change.state !== "enable") {
        if (change.state === "disable") {
            prior.status = "disabled"
            prior.revision++
        } else state.rules = state.rules.filter((r) => r.id !== prior.id)
        return
    }
    const rule = change.action === "saveRule" ? change.rule : prior
    if (!rule || !scope) conflict()
    const binding = confirmable(rule, document, scope)
    if (!binding) invalid("请核对规则范围，仅保存公开的业务约定，勿包含凭证、记录或代码。")
    if (change.action === "rule" && prior?.binding !== binding.binding) invalid("绑定已变化，请修改并重新确认规则。")
    if (
        rule.overrides &&
        !view.rules.some((r) => r.id === rule.overrides && r.id !== prior?.id && !r.componentId && !r.queryId && r.status === "confirmed")
    )
        invalid("请选择当前生效的工作台规则。")
    if (
        view.rules.some(
            (r) =>
                r.id !== prior?.id &&
                r.status === "confirmed" &&
                r.componentId === rule.componentId &&
                r.queryId === rule.queryId &&
                (r.title === rule.title || (!!rule.overrides && r.overrides === rule.overrides)),
        )
    )
        invalid("同一范围已有对应规则，请修改原规则。")
    if (!prior && state.rules.length >= maxWorkspaceRules) invalid(`规则已达到 ${maxWorkspaceRules} 条，请先清理不再使用的规则。`)
    if (prior) {
        state.rules = state.rules.filter((r) => r.id !== prior.id)
        for (const dependent of state.rules)
            if (dependent.overrides === prior.id) {
                dependent.status = "needs_review"
                dependent.revision++
            }
    }
    state.rules.push({ ...rule, ...binding, id: prior?.id ?? randomUUID(), revision: (prior?.revision ?? 0) + 1, status: "confirmed" })
}

export function mergeProgress(prior: SavedTask, report: TaskProgress, before?: WorkspaceDocument, after?: WorkspaceDocument) {
    const updated = before && after ? reconcile(prior, after, taskChecks(before, prior.progress)) : prior
    const items = updated.progress.items.map((item) => {
        const next = report.items.find((candidate) => candidate.id === item.id)
        if (!next || item.status === "cancelled" || item.status === "paused") return item
        if (next.requirement !== item.requirement) invalid("继续制作时沿用原有事项的 ID 和需求，新增事项请分配独立 ID。")
        const dependsOn = [...new Set([...(item.dependsOn ?? []), ...(next.dependsOn ?? [])])]
        return { ...next, ...(dependsOn.length && { dependsOn }) }
    })
    for (const item of report.items) if (!items.some((previous) => previous.id === item.id)) items.push(item)
    const result = taskProgressSchema.safeParse({ ...report, items })
    if (!result.success) invalid(`合并后的任务有重复、循环依赖或超过 ${MAX_TASK_ITEMS} 项，请拆分为独立任务组。`)
    const needsReview = updated.needsReview.filter((id) => !items.some((i) => i.id === id && i.status === "completed"))
    return propagateReview({
        ...updated,
        progress: result.data,
        needsReview,
        missingComponents: updated.missingComponents.filter((id) => needsReview.includes(id)),
    })
}

export class WorkspaceMemoryService {
    readonly #receipts = new Map<string, Receipt>()
    constructor(
        private storage: Storage,
        private sources: GenerationSources,
        private workspaces: WorkspaceStore,
        private catalog: ReadActionCatalog,
    ) {}

    private read(id: string): StoredMemory {
        const row = this.storage.db
            .prepare("SELECT revision, encrypted_payload FROM workspace_assistant_memory WHERE workspace_id=?")
            .get(id) as { revision: number; encrypted_payload: string } | undefined
        if (!row) return { purpose: "workspace-memory", workspaceId: id, revision: 0, rules: [], tasks: [] }
        const data = storedMemorySchema.parse(this.storage.open(row.encrypted_payload))
        if (data.workspaceId !== id || data.revision !== row.revision) conflict()
        return data
    }

    private assertCurrent(base: Base) {
        const row = this.storage.db.prepare("SELECT revision FROM workspace_assistant_memory WHERE workspace_id=?").get(base.id) as
            | { revision: number }
            | undefined
        if ((row?.revision ?? 0) !== base.memoryRevision || this.workspaces.revision(base.id) !== base.revision) conflict()
    }

    // Called inside the workspace transaction, including on first save.
    private write(state: StoredMemory) {
        state.revision++
        const payload = this.storage.seal(storedMemorySchema.parse(state))
        const result = this.storage.db
            .prepare(
                `INSERT INTO workspace_assistant_memory(workspace_id,revision,encrypted_payload) VALUES (?,?,?)
            ON CONFLICT(workspace_id) DO UPDATE SET revision=excluded.revision,encrypted_payload=excluded.encrypted_payload
            WHERE workspace_assistant_memory.revision=excluded.revision-1`,
            )
            .run(state.workspaceId, state.revision, payload)
        if (!result.changes) conflict()
    }

    async manage(id: string, assertSession: () => void, change?: MemoryChange) {
        assertSession()
        const { document, revision } = this.workspaces.requireWorkspace(id)
        const state = this.read(id)
        if (change && (revision !== change.workspaceRevision || state.revision !== change.memoryRevision)) conflict()
        if (!change && !state.revision) return project(state, document, revision)
        let scope: GenerationScope | undefined
        try {
            const prepared = await prepareSources(
                this.sources,
                new Set(workspaceSourceIds(document)),
                AbortSignal.timeout(15000),
                undefined,
                this.catalog,
            )
            const editor = prepareEditor({ kind: "saved", workspaceId: id, revision, document, localRevision: 1 })
            if (!validateEditor(editor, prepared).length) scope = prepared
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error
        }
        const check = () => {
            assertSession()
            this.assertCurrent({ id, revision, memoryRevision: state.revision })
            scope?.assertScopeCurrent()
        }
        check()
        const snapshot = () => {
            const view = project(state, document, revision, scope)
            if (scope && (view.restrictedRules || view.restrictedTasks)) {
                const hidden = (all: { id: string }[], visible: { id: string }[]) =>
                    all
                        .filter((item) => !visible.some((v) => v.id === item.id))
                        .map((item) => item.id)
                        .sort()
                view.restrictedSet = this.storage.fingerprint(
                    JSON.stringify([
                        "restricted-workspace-memory",
                        id,
                        revision,
                        state.revision,
                        hidden(state.tasks, view.tasks),
                        hidden(state.rules, view.rules),
                    ]),
                )
            }
            return view
        }
        const view = snapshot()
        if (!change) return view
        return this.storage.db
            .transaction(() => {
                check()
                if (change.action === "clearRestricted") {
                    if (
                        !scope ||
                        !view.restrictedSet ||
                        change.restrictedSet !== view.restrictedSet ||
                        change.restrictedRules !== view.restrictedRules ||
                        change.restrictedTasks !== view.restrictedTasks ||
                        (!view.restrictedTasks && !view.restrictedRules)
                    )
                        conflict()
                    state.tasks = state.tasks.filter((t) => view.tasks.some((v) => v.id === t.id))
                    state.rules = state.rules.filter((r) => view.rules.some((v) => v.id === r.id))
                } else if (change.action === "task" || change.action === "resumeItem") {
                    const task = state.tasks.find((t) => t.id === change.id && t.revision === change.revision)
                    const current = view.tasks.find((t) => t.id === change.id)
                    if (!task || !current) conflict()
                    if (change.action === "resumeItem") {
                        const item = task.progress.items.find((i) => i.id === change.itemId)
                        if (current.status !== "active" || item?.status !== "paused") conflict()
                        item.status = "pending"
                        task.status = "active"
                        task.revision++
                    } else if (change.state === "remove") state.tasks = state.tasks.filter((t) => t !== task)
                    else {
                        if (
                            current.status === "cancelled" ||
                            current.status === "completed" ||
                            (change.state === "resume" && current.status !== "paused") ||
                            (change.state === "pause" && current.status !== "active")
                        )
                            conflict()
                        task.status = change.state === "pause" ? "paused" : change.state === "resume" ? "active" : "cancelled"
                        task.revision++
                    }
                } else changeRule(state, view, change, document, scope)
                this.write(state)
                return snapshot()
            })
            .immediate()
    }

    open(input: AssistantTurn, saved: WorkspaceDocument | undefined, prepared: PreparedScope, link?: AssistantTurn["resumeTask"]) {
        const editor = input.editor
        const { scope } = prepared
        const eligible = !prepared.standaloneOnly && !prepared.rebind.length && !prepared.selectedTable && !prepared.editor.remainder
        const base = eligible && editor?.kind === "saved" && saved ? { id: editor.workspaceId, revision: editor.revision } : undefined
        const data = base && this.read(base.id)
        const version = base && data && { ...base, memoryRevision: data.revision }
        // A sealed reminder may refer to a proposed draft that has not been saved yet.
        // Once the directory advances, only the same authorized task revision is valid.
        const linked = link && data?.tasks.find((t) => t.id === link.id)
        const allowReminder =
            !link ||
            editor?.kind === "newDraft" ||
            (data &&
                (data.revision === link.memoryRevision ||
                    (linked &&
                        linked.revision === link.revision &&
                        linked.status !== "paused" &&
                        linked.status !== "cancelled" &&
                        scope.memoryStamp(linked.sourceIds) === linked.stamp)))
        let taskLink = input.resumeTask ?? (allowReminder ? link : undefined)
        // On the request path, revalidate only the chosen task. Other groups
        // remain available through the authenticated workspace directory.
        if (data) data.tasks = data.tasks.filter((t) => t.id === input.resumeTask?.id)
        const view = data && base && editor && project(data, editor.document, base.revision, scope)
        const unchanged = !!(saved && editor && isDeepStrictEqual(saved, editor.document))
        if (view && saved && data && base && !unchanged) {
            const persisted = project(data, saved, base.revision, scope)
            view.rules = view.rules.filter((r) => persisted.rules.some((p) => p.id === r.id && p.status === r.status))
        }
        const request = input.resumeTask
        const task = request && view?.tasks.find((t) => t.id === request.id && t.revision === request.revision)
        if (
            request &&
            (!task ||
                task.status !== "active" ||
                !hasRemainingTasks(task.progress) ||
                view?.memoryRevision !== request.memoryRevision ||
                !saved ||
                !editor ||
                (!unchanged && stableDocumentJson(saved) !== stableDocumentJson(editor.document)))
        )
            conflict()
        const check = () => {
            if (version) this.assertCurrent(version)
        }
        check()
        const full = eligible && !scope.target && !input.consultation && !input.continuation?.objectRef && !input.continuation?.pageRef
        return {
            view,
            task,
            check,
            full,
            version,
            allowReminder,
            get taskLink() {
                return taskLink
            },
            singleQuery: saved?.queries.length === 1 && isDeepStrictEqual(saved.queries[0], editor?.document.queries[0]),
            issue: (
                session: string,
                mode: "create" | "edit",
                document: WorkspaceDocument,
                progress: TaskProgress,
                allOrNothing: boolean,
                merged?: SavedTask,
            ) => {
                if (
                    !full ||
                    !session ||
                    (task && mode !== "edit") ||
                    !publicProgress(document, progress) ||
                    (editor && !publicProgress(editor.document, progress)) ||
                    (saved && !publicProgress(saved, progress))
                )
                    return
                const sourceIds = scope.sourceIds()
                const stamp = scope.memoryStamp(sourceIds)
                if (!stamp || sourceIds.some((id) => !workspaceSourceIds(document).includes(id))) return
                const id = randomUUID()
                const now = Date.now()
                for (const [key, value] of this.#receipts) if (value.expires <= now) this.#receipts.delete(key)
                if (this.#receipts.size >= 128) this.#receipts.delete(this.#receipts.keys().next().value!)
                const needsReview = merged?.needsReview ?? []
                taskLink = {
                    id: task?.id ?? randomUUID(),
                    revision: (task?.revision ?? 0) + 1,
                    memoryRevision: mode === "edit" ? (version?.memoryRevision ?? 0) : 0,
                }
                this.#receipts.set(id, {
                    session,
                    expires: now + 30 * 60_000,
                    base: mode === "edit" ? version : undefined,
                    validate: scope.deferredValidation(),
                    fingerprint: this.storage.fingerprint(stableDocumentJson(document)),
                    task: {
                        id: taskLink.id,
                        revision: taskLink.revision,
                        workspaceRevision: 1,
                        goal: task?.goal ?? mode,
                        progress,
                        allOrNothing,
                        sourceIds,
                        stamp,
                        checks: [],
                        needsReview,
                        missingComponents: merged?.missingComponents ?? [],
                        status: hasRemainingTasks(progress) || progress.items.some((i) => i.status === "paused") ? "active" : "completed",
                    },
                })
                return id
            },
        }
    }

    async bind(id: string, session: string | undefined, document: WorkspaceDocument, base?: { id: string; revision: number }) {
        const receipt = this.#receipts.get(id)
        if (!receipt || receipt.expires <= Date.now())
            throw new ServiceError("invalid_input", "制作进度凭据已过期。再次保存将仅保存工作台文档。", "workspace_progress_expired")
        if (
            receipt.session !== session ||
            base?.id !== receipt.base?.id ||
            base?.revision !== receipt.base?.revision ||
            this.storage.fingerprint(stableDocumentJson(document)) !== receipt.fingerprint
        )
            conflict()
        await receipt.validate.assertStructureCurrent(AbortSignal.timeout(15000))
        return (saved: StoredWorkspace) => {
            if (this.#receipts.get(id) !== receipt || receipt.expires <= Date.now())
                throw new ServiceError("invalid_input", "制作进度凭据已过期。再次保存将仅保存工作台文档。", "workspace_progress_expired")
            if (base && saved.id !== base.id) conflict()
            receipt.validate.assertScopeCurrent()
            const state = this.read(saved.id)
            if (state.revision !== (receipt.base?.memoryRevision ?? 0)) conflict()
            const task = receipt.task
            const previous = state.tasks.find((t) => t.id === task.id)
            if (task.revision !== (previous?.revision ?? 0) + 1) conflict()
            if (!previous && state.tasks.length >= maxWorkspaceTasks)
                throw new ServiceError("invalid_input", `制作任务已达 ${maxWorkspaceTasks} 组。再次保存将仅保存工作台文档。可在“制作进度与规则”中移除不再需要的任务，再发起新任务。`, "workspace_progress_full")
            state.tasks = state.tasks.filter((t) => t !== previous)
            state.tasks.unshift({ ...task, workspaceRevision: saved.revision, checks: taskChecks(saved.document, task.progress) })
            this.write(state)
            return () => this.#receipts.delete(id)
        }
    }
}
