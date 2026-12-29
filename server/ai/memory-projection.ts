import { createHash } from "node:crypto"
import { stableDocumentJson } from "../../shared/document-json.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { isActiveTask } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { RuleContent, SavedRule, SavedTask } from "../../shared/schemas/workspace-memory.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { rootBindings } from "./binding-evidence.js"
import { displayScope } from "./display-scope.js"
import type { GenerationScope } from "./generation-sources.js"
import type { StoredMemory } from "./schemas/workspace-memory.js"

function digest(value: unknown, serialize: (value: unknown) => string = JSON.stringify) {
    return createHash("sha256").update(serialize(value)).digest("hex")
}

// Only short, public descriptions can outlive a dialogue. Never store a
// partially redacted condition as a new requirement.
export function publicDescription(document: WorkspaceDocument) {
    const { project } = displayScope(
        document,
        document.queries.flatMap((q) => [q.sql, ...Object.values(q.parameters ?? {})]),
    )
    const sensitive =
        /(?:[{}\p{Cc}]|:\/\/|=>|\b(?:function|return|select\b.+\bfrom|Bearer|password|token|secret|api[_ -]?key|authorization|cookie|sessionId|receipt|data:|sk-[\w-]{8,})\b|密码|口令|密钥|令牌|凭证|票据|[\w-]{32,}|[\w.+-]+@[\w.-]+\.\w+|\d{9,})/iu
    return (value?: string) => !value || (!sensitive.test(value.normalize("NFKC")) && project(value) === value)
}

export function publicProgress(document: WorkspaceDocument, progress: TaskProgress) {
    const safe = publicDescription(document)
    const { project } = displayScope(document)
    // Document identifiers may be opaque UUIDs. Only the server's verified
    // component and evidence references get this treatment, never prose.
    const reference = (value?: string) =>
        !value || safe(value) || (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(value) && project(value) === value)
    return (
        !progress.privateContext &&
        progress.items.every(
            (item) =>
                [item.id, item.requirement, item.reason, item.suggestion, ...(item.evidence?.map((e) => e.field) ?? [])].every(safe) &&
                [...(item.componentIds ?? []), ...(item.evidence?.flatMap((e) => [e.controlId, e.queryId]) ?? [])].every(reference),
        )
    )
}

export function ruleBinding(document: WorkspaceDocument, rule: RuleContent) {
    const { components, queries } = rootBindings(document)
    const target = components.find((c) => c.id === rule.componentId && c.type !== "placeholder")
    const query = queries.find((q) => q.id === (target && target.type !== "placeholder" ? target.queryId : rule.queryId))
    if ((rule.componentId || rule.queryId) && !query) return
    const sourceIds = query ? [query.datasourceId] : workspaceSourceIds(document).sort()
    return { sourceIds, binding: digest([sourceIds, target?.type, query]) }
}

export function visibleRule(
    { stamp, binding, ...rule }: StoredMemory["rules"][number],
    document: WorkspaceDocument,
    scope?: GenerationScope,
): SavedRule | undefined {
    const safe = publicDescription(document)
    if (scope?.memoryStamp(rule.sourceIds) !== stamp || !safe(rule.title) || !safe(rule.requirement)) return
    if (ruleBinding(document, rule)?.binding !== binding) rule.status = "needs_review"
    return rule
}

type CheckItem = Partial<TaskProgress["items"][number]>

// Both conversation and saved-task checks are local. Field evidence may be
// reused only when the original binding and the effective display still match.
export function taskChecks(document: WorkspaceDocument, progress: { items: CheckItem[] }, mode: "component" | "field" = "component") {
    const { components, queries } = rootBindings(document)
    const needed = new Set(progress.items.flatMap(item => item.status === "completed" ? item.componentIds ?? [] : []))
    type Proof = NonNullable<CheckItem["evidence"]>
    const bindings = new Map<string, { full: string | null; fields?: (proof: Proof) => string | null }>()
    for (const c of components) {
        if (c.type === "placeholder" || !needed.has(c.id)) continue
        const query = queries.find(q => q.id === c.queryId)
        if (!query) continue
        const full = mode === "component" ? digest([c, query]) : null
        if (c.type === "metric" || c.type === "chart") {
            const check = digest([{ ...c, title: undefined }, query], stableDocumentJson)
            bindings.set(c.id, { full, fields: proof => proof.every(e => e.kind === c.type && !e.removed && e.field &&
                (!e.queryId || e.queryId === query.id) && query.fields.includes(e.field)) ? check : full })
            continue
        }
        if (c.type !== "table" || c.rowsFrom || c.form?.standalone) {
            bindings.set(c.id, { full })
            continue
        }
        const { title: _title, columns, transforms, ...table } = c
        const base = digest([table, query], stableDocumentJson)
        const column = (proof: Proof) => {
            const fields = new Set<string>()
            for (const e of proof) {
                if (e.removed || !e.field || e.kind !== "column" ||
                    (e.queryId && e.queryId !== query.id) || !query.fields.includes(e.field)) return full
                fields.add(e.field)
            }
            const scripts = transforms?.filter(t => fields.has(t.target))
            const crossField = scripts?.some(t => t.scope !== "value")
            return digest([base, [...fields], crossField ? columns : columns?.filter(c => fields.has(c.field)) ?? [],
                crossField ? transforms : scripts ?? []], stableDocumentJson)
        }
        bindings.set(c.id, { full, fields: column })
    }
    return progress.items.map((item) => {
        if (item.status !== "completed" || !item.componentIds?.length || !item.componentIds.every(id => bindings.has(id))) return null
        const checks = item.componentIds.map(id => {
            const binding = bindings.get(id)!
            const proof = item.evidence?.filter(e => e.componentId === id)
            return binding.fields && proof?.length ? binding.fields(proof) : binding.full
        })
        return checks.includes(null) ? null : digest(checks)
    })
}

export function visibleTask(
    { stamp, sourceIds, checks, ...task }: StoredMemory["tasks"][number],
    document: WorkspaceDocument,
    scope?: GenerationScope,
): SavedTask | undefined {
    if (scope?.memoryStamp(sourceIds) !== stamp || !publicProgress(document, task.progress)) return
    return reconcile(task, document, checks)
}

export function reconcile(prior: SavedTask, document: WorkspaceDocument, checks: (string | null)[]) {
    const task = { ...prior }
    const latest = taskChecks(document, task.progress)
    const changed = new Set(task.needsReview)
    const missing = new Set(task.missingComponents)
    const { items } = task.progress
    items.forEach((item, index) => {
        if (item.status !== "completed" || (latest[index] && checks[index] === latest[index])) return
        changed.add(item.id)
        if (!latest[index]) missing.add(item.id)
    })
    return propagateReview({ ...task, needsReview: [...changed], missingComponents: [...missing] })
}

export function affectedTasks(items: CheckItem[], changed: Set<string>) {
    for (let size = -1; size !== changed.size; ) {
        size = changed.size
        for (const item of items) if (item.id && item.dependsOn?.some((id) => changed.has(id))) changed.add(item.id)
    }
    return changed
}

// Reapply dependency checks after joining a resumed report as well as on read.
export function propagateReview(task: SavedTask) {
    const { items } = task.progress
    const changed = affectedTasks(items, new Set(task.needsReview))
    task.needsReview = [...changed]
    task.progress = {
        ...task.progress,
        items: items.map((item) => {
            if (!changed.has(item.id) || item.status !== "completed") return item
            return { id: item.id, requirement: item.requirement, dependsOn: item.dependsOn, status: "in_progress" as const }
        }),
    }
    if (task.status === "completed" && task.progress.items.some((item) => isActiveTask(item) || item.status === "paused"))
        task.status = "active"
    return task
}
