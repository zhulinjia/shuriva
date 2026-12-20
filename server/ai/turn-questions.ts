import { aiFailure } from "./failure.js"
import { MAX_SENDS } from "./model-budget.js"
import type { ModelStep } from "./schemas/model-output.js"
import type { Turn } from "./turn-loop.js"

type Finish = Extract<ModelStep, { kind: "finish" }>
type Call = Extract<ModelStep, { kind: "call" }>
export type QuestionFeedback = { at: number; message: string }

// Only inspect the structure of a clarification. Business meaning belongs to the model.
function questionCount(text: string) {
    const prose = text.replace(/`[^`]*`|https?:\/\/\S+/giu, "")
    return prose.match(/？+|(?<=[\p{L}\p{N}）)」])\?+(?=\s|$|\p{Script=Han})/gu)?.length ?? 0
}

// The assistant owns protocol identifiers. A user asking about one explicitly
// can still discuss it, including an identically named business field.
function asksForParameter(text: string, context: object) {
    const key = text.match(/(?:^|[。！？\n，,])\s*(?:请(?:你|您)?|需要你|需要您|please\s+)?(?:提供|指定|填写|输入|告诉我|补充|确认|provide|specify|enter)[^。！？\n]{0,32}?(工具参数|\b(?:queryId|componentId|targetId|datasourceId|sourceId|layout\.width|candidate\.version)\b)/iu)?.[1]
    if (!key) return
    if ("instruction" in context && typeof context.instruction === "string" && context.instruction.toLowerCase().includes(key.toLowerCase())) return
    return "请依据需求和已核实的结构自行补齐技术参数，使用可用的默认值。仅向用户确认影响结果的业务选择。"
}

export function questionIssue(text: string, context: object) {
    const parameter = asksForParameter(text, context)
    if (parameter) return parameter
    if (text.length > 320 || questionCount(text) > 1 ||
        (text.match(/^\s*(?:[-*•]|\d+[.、)）])\s*/gmu)?.length ?? 0) > 1) return "每次只问一件关键事项，不列问题清单。"
    const previous = "question" in context ? context.question : undefined
    const normalize = (value: string) => value.replace(/[\s。?？]+/gu, "")
    if (typeof previous === "string" && normalize(previous) === normalize(text)) return "上轮已问过此问题。请结合用户的回答继续。"
}

export function reviewQuestion(turn: Turn, { blocks }: Finish, index: number,
    progress: { onlySource?: string; questionFeedback?: QuestionFeedback }): Call | "retry" | undefined {
    const { candidates, usage, scope, tools } = turn
    if (candidates.accepted) return
    const questions = blocks.filter(block => block.kind === "question")
    const question = questions[0]
    const prose = blocks.flatMap(b => b.kind === "text" ? [b.text] : []).join("\n")
    const issue = questionCount(prose) + questions.length > 1 ? "需要用户决定时用一个 question，不在正文中列出多个问题。"
        : question && questionIssue(question.text, turn.context) || asksForParameter(prose, turn.context)
    const canRetry = index < MAX_SENDS && usage.requests < MAX_SENDS
    if (issue) {
        if (progress.questionFeedback || !canRetry) throw aiFailure("ai_invalid_response")
        progress.questionFeedback = { at: index + 1, message: issue }
        turn.options.record?.({ kind: "decision", reason: "retry" })
    }
    // Only look up the selected table or the authorized catalog, never select a table by inference.
    const sourceId = progress.onlySource
    if ((question || issue) && index === 1 && sourceId && !question?.options.length && canRetry && tools.remainingCalls &&
        !Object.hasOwn(tools.tools, "describe_workspace")) {
        const read: Call = scope.target
            ? { kind: "call", tool: "describe_dataset", args: { sourceId, tableName: scope.target.tableName } }
            : { kind: "call", tool: "list_datasets", args: { sourceId } }
        if (Object.hasOwn(tools.tools, read.tool)) return read
    }
    if (issue) return "retry"
}
