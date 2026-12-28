import { createHash } from "node:crypto"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { isActiveTask } from "../../shared/schemas/task-progress.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { RuleContent, SavedRule, SavedTask } from "../../shared/schemas/workspace-memory.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { rootBindings } from "./binding-evidence.js"
import { displayScope } from "./display-scope.js"
import type { GenerationScope } from "./generation-sources.js"
import type { StoredMemory } from "./schemas/workspace-memory.js"

function digest(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

// Only short, public descriptions can outlive a dialogue. Never store a
// partially redacted condition as a new requirement.
export function publicDescription(document: WorkspaceDocument) {
    const { project } = displayScope(
        undefined,
        undefined,
        document,
        document.queries.flatMap((q) => [q.sql, ...Object.values(q.parameters ?? {})]),
    )
    const sensitive =
        /(?:[{}\p{Cc}]|:\/\/|=>|\b(?:function|return|select\b.+\bfrom|Bearer|password|token|secret|api[_ -]?key|authorization|cookie|sessionId|receipt|data:|sk-[\w-]{8,})\b|密码|口令|密钥|令牌|凭证|票据|[\w-]{32,}|[\w.+-]+@[\w.-]+\.\w+|\d{9,})/iu
    return (value?: string) => !value || (!sensitive.test(value.normalize("NFKC")) && project(value) === value)
}

export function publicProgress(document: WorkspaceDocument, progress: TaskProgress) {
    const safe = publicDescription(document)
    const { project } = displayScope(undefined, undefined, document)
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

export function taskChecks(document: WorkspaceDocument, progress: TaskProgress) {
    const { components, queries } = rootBindings(document)
    const fingerprints = new Map(
        components.flatMap((c) =>
            c.type === "placeholder" ? [] : [[c.id, digest([c, queries.find((q) => q.id === c.queryId)])] as const],
        ),
    )
    return progress.items.map((item) => {
        if (item.status !== "completed" || !item.componentIds?.every((id) => fingerprints.has(id))) return null
        return digest(item.componentIds.map((id) => fingerprints.get(id)))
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

// Reapply dependency checks after joining a resumed report as well as on read.
export function propagateReview(task: SavedTask) {
    const changed = new Set(task.needsReview)
    const { items } = task.progress
    for (let size = -1; size !== changed.size; ) {
        size = changed.size
        for (const item of items) if (item.dependsOn?.some((id) => changed.has(id))) changed.add(item.id)
    }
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
