import { editPlanSchema } from "../workspaces/editing/schemas/edit-plan.js"
import { isReadStatement } from "../datasources/sql/syntax.js"
import type { Turn } from "./turn-state.js"
import { noteSubmission } from "./delivery-goal.js"
import { isSqlTool } from "./tools/propose-sql.js"

const editKinds = new Set<string>(editPlanSchema.shape.actions.element.options.map(action => action.shape.kind.value))

// Only the specialist that validated a target can create a reminder. Never
// persist arguments, model explanations, values or this turn's references.
export function pendingTask(turn: Turn) {
    if (turn.context.surface !== "edit" || turn.delivery && turn.delivery.goal !== "edit") return
    const script = turn.transformPlan?.pending()
    if (script && turn.lastSpecialist !== "inspection") return {
        goal: "edit", kind: "transform", target: { componentId: script.componentId, field: script.field },
        missing: script.missing,
    } as const
    if (turn.privateTask === "script" || turn.inspections?.dictionaries.proposal) return
    const probe = turn.inspections?.pending()
    if (probe) return {
        goal: "edit", kind: "mapping_information", target: { componentId: probe.componentId, field: probe.field },
        status: probe.status,
    } as const
}

export type PendingTask = NonNullable<ReturnType<typeof pendingTask>>

// Only validated receipts can reopen planning. A raw private step, including a
// correction, keeps its protection even if a later specialist hands back control.
export function privateDecision(turn: Turn) {
    if (turn.privateTask || turn.inspections?.active) return true
    if (!turn.privateContext) return false
    if (turn.isolatedStep === "script") return !turn.transformPlan?.pending()
    if (turn.isolatedStep === "inspection") return !turn.inspections?.progress
    return true
}

// History protection is monotonic within this turn, including across a replan.
export function protectContext(turn: Turn, step?: Turn["isolatedStep"]) {
    if (!step) turn.isolatedStep = undefined
    else if (!turn.privateContext) turn.isolatedStep = step
    turn.privateContext = true
}

// Classify privacy before parsing or spending a correction. An invalid batch,
// exhausted budget or rejected target must never turn private text into history.
export function protectSubmission(turn: Turn, raw: unknown) {
    if (!raw || typeof raw !== "object") return
    const calls = "calls" in raw && Array.isArray(raw.calls) ? [raw, ...raw.calls] : [raw]
    for (const call of calls as unknown[]) {
        if (!call || typeof call !== "object" || !("tool" in call)) continue
        const { tool } = call
        if (typeof tool !== "string") continue
        noteSubmission(turn, tool)
        turn.receipts?.submit(tool)
        const args = "args" in call && call.args && typeof call.args === "object" ? call.args : undefined
        if (tool === "inspect_field" && args && "correction" in args) protectContext(turn)
        if (tool === "inspect_field" && !turn.inspections?.creation) protectContext(turn, args && "targetRef" in args ? "inspection" : undefined)
        if (tool === "apply_field_dictionary" || tool === "plan_transform") protectContext(turn, tool === "plan_transform" ? "script" : undefined)
        if (isSqlTool(tool) && (!args || "destination" in args && args.destination === "mutation" ||
            !("sql" in args) || typeof args.sql !== "string" || !isReadStatement(args.sql))) protectContext(turn)
        if (tool === "plan_workspace" && (!args || !("actions" in args) || !Array.isArray(args.actions) ||
            args.actions.some(item => !item || !editKinds.has(item.kind)))) protectContext(turn)
    }
}
