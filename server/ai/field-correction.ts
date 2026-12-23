import { rejectedInput, schemaFeedback } from "./validation-feedback.js"
import type { ToolSet } from "ai"
import { aiFailure } from "./failure.js"
import { correctionFields } from "./schemas/field-correction.js"
import type { ModelStep } from "./schemas/model-output.js"
import { declarations } from "./tools/declarations.js"
import type { Turn } from "./turn-loop.js"
import { draftDiagnostics } from "./draft-validation.js"
import { metricCorrection } from "./metric-correction.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Call = Extract<ModelStep, { kind: "call" }>
export type FieldCorrection = {
    tools: ToolSet
    apply(answer: ModelStep): Call
}

export async function prepareFieldCorrection(turn: Turn, step: Call,
    issues?: readonly WorkspaceDraftIssue[]): Promise<FieldCorrection | undefined> {
    const { usage, candidates, tools, options, scope, signal, check } = turn
    if (candidates.accepted || !tools.withinInput(step.args)) return

    const fields = (issues && metricCorrection(step.args, issues, candidates.evidence)) ??
        correctionFields(step.tool, step.args)
    if (!fields) return
    if ("paths" in fields) options.onDraftRejected?.(fields.paths.map(path => ({ path, code: "invalid_document" })), fields.rule)
    else if (issues) options.onDraftRejected?.(draftDiagnostics(issues), issues[0]?.rule)
    if (!tools.remainingCalls) turn.budget.stop("tools")
    if (!turn.budget.correct()) return
    check()
    await scope.assertStructureCurrent(signal)
    check()
    usage.repair = "attempted"
    options.record?.({ kind: "decision", reason: "repair" })
    return {
        tools: declarations([{
            name: "repair_workspace",
            description: "只填写校验未通过的属性。每项说明标明原位置，数组从 0 开始。依据用户需求和已核实的结构给出有效值。其余内容由服务端保留并重新校验。",
            inputSchema: fields.schema,
            rawInput: true,
        }]),
        apply(answer) {
            if (answer.kind !== "call" || answer.tool !== "repair_workspace" || !tools.withinInput(answer.args)) {
                throw aiFailure("ai_invalid_workspace")
            }
            const parsed = fields.schema.safeParse(answer.args)
            if (!parsed.success) throw rejectedInput(schemaFeedback(parsed.error))
            const fixes: Record<string, unknown> = parsed.data
            if ("complete" in fields) return { ...step, args: fields.complete(fixes) }
            const copy = structuredClone(step)
            const root = copy.tool === "query_dataset" ? copy.args : copy.args.candidate
            for (const [index, path] of fields.paths.entries()) {
                let node: unknown = root
                for (const key of path.slice(0, -1)) {
                    if (!node || typeof node !== "object" || !Object.hasOwn(node, key)) throw aiFailure("ai_invalid_workspace")
                    node = Reflect.get(node, key)
                }
                if (!node || typeof node !== "object") throw aiFailure("ai_invalid_workspace")
                const fix = fixes["fix" + (index + 1)]
                if (fix !== undefined) Reflect.set(node, path.at(-1)!, fix)
            }
            if (!tools.withinInput(copy.args)) throw aiFailure("ai_context_too_large")
            return copy
        },
    }
}
