import type { ToolSet } from "ai"
import { aiFailure } from "./failure.js"
import { correctionFields } from "./schemas/field-correction.js"
import type { ModelStep } from "./schemas/model-output.js"
import { declarations } from "./tools/declarations.js"
import { withinToolInputLimit } from "./workspace-tools.js"
import type { Turn } from "./turn-loop.js"
import { MAX_SENDS } from "./model-budget.js"
import { preservesPeriods } from "./period-repair.js"

type Call = Extract<ModelStep, { kind: "call" }>
export type FieldCorrection = {
    tools: ToolSet
    apply(answer: ModelStep): Call
}

export async function prepareFieldCorrection(turn: Turn, step: Call, index: number): Promise<FieldCorrection | undefined> {
    const { usage, candidates, tools, options, scope, signal, check } = turn
    if (usage.repair !== "none" || candidates.accepted || !withinToolInputLimit(step.args)) return

    const fields = correctionFields(step.tool, step.args, turn.context)
    if (!fields) return
    options.onDraftRejected?.(fields.paths.map(path => ({ path, code: "invalid_document" })), fields.rule)
    if (!tools.remainingCalls || Math.max(index, usage.requests) >= MAX_SENDS) throw aiFailure("ai_tool_budget_exhausted")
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
            if (answer.kind !== "call" || answer.tool !== "repair_workspace" || !withinToolInputLimit(answer.args)) {
                throw aiFailure("ai_invalid_workspace")
            }
            const fixes: Record<string, unknown> | undefined = fields.schema.safeParse(answer.args).data
            if (!fixes) throw aiFailure("ai_invalid_workspace")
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
            if (!withinToolInputLimit(copy.args)) throw aiFailure("ai_context_too_large")
            if (!preservesPeriods(root, fields.paths, turn.context)) throw aiFailure("ai_invalid_workspace")
            return copy
        },
    }
}
