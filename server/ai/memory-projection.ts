import { createHash } from "node:crypto"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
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
export function publicDescription(document?: WorkspaceDocument) {
    const { project } = displayScope(
        document,
        document?.queries.flatMap((q) => [q.sql, ...Object.values(q.parameters ?? {})]),
    )
    const sensitive =
        /(?:[{}\p{Cc}]|:\/\/|=>|\b(?:function|return|select\b.+\bfrom|Bearer|password|token|secret|api[_ -]?key|authorization|cookie|sessionId|receipt|data:|sk-[\w-]{8,})\b|密码|口令|密钥|令牌|凭证|票据|[\w-]{32,}|[\w.+-]+@[\w.-]+\.\w+|\d{9,})/iu
    return (value?: string) => !value || (!sensitive.test(value.normalize("NFKC")) && project(value) === value)
}

export function publicProgress(document: WorkspaceDocument, progress: TaskProgress) {
    const safe = publicDescription(document)
    return !progress.privateContext && progress.items.every(item =>
        [item.id, item.requirement, item.reason, item.suggestion, ...item.dependsOn ?? []].every(safe))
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

// Reminders grant no access and carry no assumptions about completed work.
export function visibleTask(
    { stamp, sourceIds, ...task }: StoredMemory["tasks"][number],
    document: WorkspaceDocument,
    scope?: GenerationScope,
): SavedTask | undefined {
    if (scope?.memoryStamp(sourceIds) !== stamp || !publicProgress(document, task.progress)) return
    return task
}
