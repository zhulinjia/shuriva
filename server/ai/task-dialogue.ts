import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { rootBindings } from "./binding-evidence.js"
import { affectedTasks, taskChecks } from "./memory-projection.js"
import type { GenerationScope } from "./generation-sources.js"

type ReminderItem = Partial<TaskProgress["items"][number]> & { redacted?: true }
type Reminder = { items: ReminderItem[]; interrupted?: true }

// Only the latest report belongs to the conversation. Neither the draft
// document nor any credentials, selection handles or probe data are stored.
export type TaskSnapshot = {
    link?: AssistantTurn["resumeTask"]
    rules?: string
    revision: number
    scope: string
    document?: string
    checks?: (string | null)[]
    stamps?: string[]
    report: Reminder
}

type Project = (text?: string) => string | undefined

// A hidden task ID is also hidden when another task refers to it.
function visibleDependencies(items: ReminderItem[]) {
    const exposed = new Set(items.map(item => item.id))
    return items.map(item => {
        if (!item.dependsOn?.some(id => !exposed.has(id))) return item
        const clean = { ...item, redacted: true as const }
        delete clean.dependsOn
        return clean
    })
}

// Keep positions stable for follow-ups such as “use the third alternative”.
// Never retain a fragment of an unsafe requirement as an actionable task.
function projectReport(report: Reminder, project: Project): Reminder | undefined {
    const items = report.items.map((item): ReminderItem => {
        if (!project(item.requirement)) return { redacted: true }
        const next = { ...item }
        for (const key of ["id", "reason", "suggestion"] as const) {
            if (item[key] && !project(item[key])) {
                delete next[key]
                next.redacted = true
            }
        }
        if (item.componentIds?.some(id => !project(id))) {
            delete next.componentIds
            next.redacted = true
        }
        if (item.evidence?.some(entry => !next.componentIds?.includes(entry.componentId) ||
            [entry.field, entry.controlId, entry.queryId].some(ref => ref && !project(ref)))) {
            delete next.evidence
            next.redacted = true
        }
        return next
    })
    if (items.some(item => item.requirement)) return { ...report, items: visibleDependencies(items) }
}

function expanded(previous: string[], scope: GenerationScope) {
    const current = new Set(scope.taskScope())
    return current.size > previous.length && previous.every(stamp => current.has(stamp))
}

export function taskDialogue(snapshot: TaskSnapshot | undefined, scope: GenerationScope, fingerprint: string,
    canExpand: boolean, project: Project, rules?: string) {
    const projected = snapshot && projectReport(snapshot.report, project)
    const previous = snapshot && projected ? { ...snapshot, report: projected } : undefined
    return {
        context(visible?: WorkspaceDocument | null, document?: string, current?: WorkspaceDocument) {
            if (!previous || previous.rules !== rules) return
            const changed = previous.scope !== fingerprint
            if (changed && !(canExpand && previous.stamps && expanded(previous.stamps, scope))) return
            const ids = new Set(visible && rootBindings(visible).components.filter(c => c.type !== "placeholder").map(c => c.id))
            const edited = previous.document !== document
            const latest = !changed && edited && current && previous.checks
                ? taskChecks(current, previous.report, "field") : undefined
            const stale = new Set<string>()
            const projected = previous.report.items.map((item, i): ReminderItem => {
                const hidden = item.componentIds?.some(id => !ids.has(id))
                const invalid = edited && item.status === "completed" && (!latest?.[i] || latest[i] !== previous.checks?.[i])
                if (item.id && (hidden || invalid || changed || item.redacted)) stale.add(item.id)
                return hidden ? { redacted: true } : item
            })
            affectedTasks(previous.report.items, stale)
            const items = visibleDependencies(projected).map((item): ReminderItem => {
                if (!item.evidence || (!item.redacted && item.id && !stale.has(item.id))) return item
                const clean = { ...item }
                delete clean.evidence
                return clean
            })
            if (!items.some(item => item.requirement)) return
            return {
                taskRevision: previous.revision,
                taskProgress: { ...previous.report, items },
                ...(changed || stale.size || items.some(item => item.redacted)
                    ? { taskProgressNeedsReview: true } : {}),
            }
        },
        retain(report: TaskProgress | undefined, document?: string, after?: Project, link?: TaskSnapshot["link"],
            base?: WorkspaceDocument): TaskSnapshot | undefined {
            const fresh = report && !report.privateContext ? projectReport(report, project) : undefined
            const current = fresh ? { revision: (snapshot?.revision ?? 0) + 1,
                checks: base ? taskChecks(base, fresh, "field") : undefined,
                scope: fingerprint, rules, link, document, report: fresh, stamps: canExpand ? scope.taskScope() : undefined } : previous
            if (!current || !after) return current
            const clean = projectReport(current.report, after)
            if (clean) return { ...current, report: clean }
        },
    }
}
