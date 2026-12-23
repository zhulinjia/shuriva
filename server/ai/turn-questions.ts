import { aiFailure } from "./failure.js"
import type { AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { Turn } from "./turn-loop.js"
import type { TurnRepair } from "./turn-repair.js"

type Finish = Extract<ModelStep, { kind: "finish" }>
type Call = Extract<ModelStep, { kind: "call" }>
export type QuestionFeedback = { at: number; message: string }

// Compare against a signed previous question. Punctuation and list syntax
// may occur in ordinary field labels and are never used to infer a question.
function repeated(text: string, context: object) {
    return "question" in context && typeof context.question === "string" && text.trim() === context.question.trim()
}

// Validators, read limits and recovery can produce a question after the model
// decision. A duplicate must never confirm a value, undo a restriction or loop.
export function avoidRepeat(turn: Turn, blocks: AssistantBlock[]): AssistantBlock[] {
    const question = blocks.find(b => b.kind === "question")
    if (!question || turn.pendingDisplay || turn.candidates.displayQuestion || question.privateContext ||
        !repeated(question.text, turn.context)) return blocks
    const outcome = turn.context.surface === "edit" ? "原工作台保持不变。" : "尚未生成预览。"
    const text = question.blocked ? "再次尝试时仍遇到同一问题。" + question.text
        : "助手未能把你的补充应用到任务中，已停止重复追问。" + outcome + "可以继续按原需求重试。"
    return [...blocks.filter(b => b.kind === "evidence"),
        { kind: "text", text, refs: [], blocked: question.blocked ?? "duplicate_question" }]
}

export function questionIssue(text: string, context: object) {
    if (text.length > 320) return "question.text 最长 320 个字符，请只问一个影响结果的业务问题。"
    // A model may ask about data or scope, never request internal protocol keys.
    if (/\b(?:controlId|queryId|componentId|targetId|datasourceId|sourceId|candidate\.version)\b/u.test(text))
        return "内部标识由工具提供，不能要求用户填写。"
    if (repeated(text, context)) return "上轮已问过此问题。请结合用户的回答继续，不要改写成同一问题。"
}

export function reviewQuestion(turn: Turn, { blocks }: Finish, index: number,
    progress: { onlySource?: string; questionFeedback?: QuestionFeedback; repair?: TurnRepair }): Call | "retry" | undefined {
    const { candidates, budget, scope, tools } = turn
    if (candidates.accepted) return
    const questions = blocks.filter(block => block.kind === "question")
    const question = questions[0]
    const issue = questions.length > 1 ? "一次只能返回一个 question，请先确认影响结果的关键业务选择。"
        : question && questionIssue(question.text, turn.context) ||
            (blocks.some(b => b.kind === "text" && repeated(b.text, turn.context)) ? "上轮已问过此问题。请利用已有回答继续。" : undefined)
    const canRetry = budget.canCorrect
    if (issue) {
        if (progress.repair || (progress.questionFeedback?.message === issue && budget.stalled()) || !budget.correct()) {
            throw aiFailure("ai_invalid_response")
        }
        progress.questionFeedback = { at: index + 1, message: issue }
        turn.options.record?.({ kind: "decision", reason: "retry" })
    }
    // Only look up the selected table or the authorized catalog, never select a table by inference.
    const sourceId = progress.onlySource
    if (!progress.repair && (issue || (question && scope.target)) && index === 1 && sourceId && !question?.options.length && canRetry && tools.remainingCalls &&
        !Object.hasOwn(tools.tools, "describe_workspace")) {
        const read: Call = scope.target
            ? { kind: "call", tool: "describe_dataset", args: { sourceId, tableName: scope.target.tableName } }
            : { kind: "call", tool: "list_datasets", args: { sourceId } }
        if (Object.hasOwn(tools.tools, read.tool)) return read
    }
    if (issue) return "retry"
}
