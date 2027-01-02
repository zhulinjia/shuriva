import { taskReportSchema, type TaskProgress } from "../../shared/schemas/task-progress.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { GenerationScope } from "./generation-sources.js"

type ReminderItem = Partial<TaskProgress["items"][number]> & { redacted?: true }
type Reminder = { items: ReminderItem[]; interrupted?: true }

// Only the latest report belongs to the conversation. Neither the draft
// document nor any credentials, selection handles or probe data are stored.
export type TaskSnapshot = {
    atomic?: { goal: "create" | "edit"; origin: string }
    link?: AssistantTurn["resumeTask"]
    rules?: string
    revision: number
    scope: string
    document?: string
    stamps?: string[]
    report?: Reminder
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
        const { requirement, status, dependsOn, redacted } = item
        const next: ReminderItem = { requirement, status, ...(dependsOn && { dependsOn }), ...(redacted && { redacted }) }
        for (const key of ["id", "reason", "suggestion"] as const) {
            const value = item[key]
            if (!value) continue
            if (project(value)) next[key] = value
            else next.redacted = true
        }
        return next
    })
    if (items.some(item => item.requirement)) return { items: visibleDependencies(items), ...(report.interrupted && { interrupted: true }) }
}

function expanded(previous: string[], scope: GenerationScope) {
    const current = new Set(scope.taskScope())
    return current.size > previous.length && previous.every(stamp => current.has(stamp))
}

export function taskDialogue(snapshot: TaskSnapshot | undefined, scope: GenerationScope, fingerprint: string,
    canExpand: boolean, project: Project, rules?: string) {
    const status = taskReportSchema.shape.items.element.shape.status
    const valid = snapshot?.report?.items.every(item => !item.status || status.safeParse(item.status).success)
    const projected = valid && snapshot?.report ? projectReport(snapshot.report, project) : undefined
    const previous = snapshot && (projected || snapshot.atomic) ? { ...snapshot, report: projected } : undefined
    return {
        context(document?: string, originVisible?: boolean) {
            if (!previous || previous.rules !== rules) return
            const changed = previous.scope !== fingerprint
            if (changed && !(canExpand && previous.stamps && expanded(previous.stamps, scope))) return
            const edited = previous.document !== document
            const { report, atomic } = previous
            const hold = atomic && originVisible && !changed && !edited
            if (!report && !hold) return
            return {
                ...(hold && { taskConstraints: { allOrNothing: true as const, goal: atomic.goal } }),
                ...(report && { taskRevision: previous.revision, taskProgress: report }),
                ...(report && (changed || edited || report.items.some(item => item.redacted))
                    ? { taskProgressNeedsReview: true } : {}),
            }
        },
        retain(report: TaskProgress | undefined, document?: string, after?: Project, link?: TaskSnapshot["link"],
            atomic?: TaskSnapshot["atomic"]): TaskSnapshot | undefined {
            // Without a new report keep existing reminders in their original scope.
            // A delivered draft releases only the matching unresolved delivery hold.
            const fresh = report && !report.privateContext ? projectReport(report, project) : undefined
            const sameScope = previous?.scope === fingerprint && previous.rules === rules
            if (report && !report.privateContext && !report.items.length && !atomic) return
            const current = fresh || atomic ? {
                revision: (snapshot?.revision ?? 0) + 1, atomic, scope: fingerprint, rules, link, document,
                report: fresh ?? (sameScope ? previous?.report : undefined), stamps: canExpand ? scope.taskScope() : undefined,
            } : previous
            if (!current || !after) return current
            const clean = current.report && projectReport(current.report, after)
            if (clean) return { ...current, report: clean, atomic: sameScope ? undefined : current.atomic }
        },
    }
}
