import { deliverySchema } from "./schemas/delivery.js"
import { isReadStatement } from "../datasources/sql/syntax.js"
import type { Turn } from "./turn-state.js"
import { noteSubmission } from "./delivery-goal.js"
import { isSqlTool } from "./tools/propose-sql.js"

// Protection is monotonic within this turn, including across a replan.
export function protectContext(turn: Turn) {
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
        const args = "args" in call && call.args && typeof call.args === "object" ? call.args : undefined
        if (tool === "inspect_field" && args && "correction" in args) protectContext(turn)
        if (tool === "inspect_field" && !turn.inspections?.creation) {
            const declaration = turn.delivery ?? (args && "delivery" in args ? deliverySchema.safeParse(args.delivery).data : undefined)
            if ((declaration?.requirements.length ?? 0) < 2) protectContext(turn)
        }
        if (tool === "apply_field_dictionary" || tool === "plan_transform") protectContext(turn)
        if (isSqlTool(tool) && (!args || "destination" in args && args.destination === "mutation" ||
            !("sql" in args) || typeof args.sql !== "string" || !isReadStatement(args.sql))) protectContext(turn)
        if (!args) {
            if (tool === "plan_workspace") protectContext(turn)
            continue
        }
        if (tool === "plan_workspace" && (!("actions" in args) || !Array.isArray(args.actions) ||
            args.actions.some(action => !action || typeof action.kind !== "string" ||
                action.kind === "displayRule" || action.incomplete === "displayRule"))) {
            protectContext(turn)
        }
    }
}
