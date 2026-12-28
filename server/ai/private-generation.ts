import { ServiceError } from "../errors.js"
import { modelAttempt } from "./model-decision.js"
import type { TurnBudget } from "./model-budget.js"
import { rejectedInput, rejectionFeedback, type Feedback } from "./validation-feedback.js"

type PrivateTask<T> = {
    request(validation: Feedback[] | undefined): Promise<unknown>
    validate(raw: unknown): T
    recheck(): Promise<void> | void
    onRetry?(): void
}

// A dedicated request may only regenerate its own output. Keep the payload out
// of the next prompt, including rejected script sources and invalid label text.
export async function generatePrivate<T>(tool: string, task: PrivateTask<T>, budget: TurnBudget): Promise<T> {
    let validation: Feedback[] | undefined
    for (;;) {
        let raw: unknown
        try {
            try {
                raw = await task.request(validation)
            } finally {
                await task.recheck()
            }
            if (!budget.withinInput(raw)) budget.stop("input")
            return task.validate(raw)
        } catch (error) {
            if (!(error instanceof ServiceError) || (error.reason !== "ai_invalid_response" &&
                error.reason !== "ai_invalid_tool_call")) throw error
            const issues = rejectionFeedback(error) ?? [{ code: "invalid_response", path: [], stage: "contract" as const,
                reason: "只通过 " + tool + " 提交一份符合其参数定义的结果。" }]
            validation = issues.map(issue => ({ ...issue, tool }))
            if (!budget.attempt({ tool, raw: raw ?? modelAttempt(error) }, validation) || !budget.correct()) {
                throw rejectedInput(validation, "ai_invalid_response")
            }
            task.onRetry?.()
        }
    }
}

// Label and description tasks refer only to slots issued by this request.
// A rejected or duplicated key is reported by position. Never echo its value.
export function checkedSlotValues<K extends string | number>(keys: Iterable<K>, entries: [K, string][],
    list: string, field: string, complete: boolean) {
    const pending = new Set(keys)
    const values = new Map<K, string>()
    const issues: Feedback[] = []
    for (const [position, [key, value]] of entries.entries()) {
        if (!pending.delete(key)) {
            const duplicate = values.has(key)
            issues.push({ code: duplicate ? "duplicate_ref" : "unknown_ref", path: [list, position, field], stage: "contract",
                reason: duplicate ? "同一个 " + field + " 只能填写一次。" : "仅使用本次任务列出的 " + field + "。" })
            continue
        }
        values.set(key, value)
    }
    if (complete && pending.size) issues.unshift({
        code: "missing_ref", path: [list], stage: "contract",
        reason: "请完整提交整批。缺少 " + field + " " + [...pending].join("、") + "。",
    })
    if (issues.length) throw rejectedInput(issues.slice(0, 6))
    return values
}
