import { changeDisplayPlan } from "@shared/display-plan/edit"
import { planKey } from "@shared/display-plan/document"
import { conditionKey, isDisplayDomain, displayLimits, type DisplayCondition, type DisplayPlan, type DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"

export const operators = {
    "text.eq": "等于", "text.startsWith": "开头是", "text.endsWith": "结尾是", "text.contains": "包含",
    email: "邮箱域名", isEmpty: "为空",
}

export type RuleForm = {
    op: keyof typeof operators
    expected: string
    value: string
    insensitive: boolean
    preserved?: DisplayCondition
}

export function ruleForm(rule?: DisplayRule): RuleForm {
    const form: RuleForm = { op: "text.eq", expected: "", value: rule?.then.value ?? "", insensitive: false }
    if (!rule) return form
    const { when } = rule
    if (when.op === "isEmpty") return { ...form, op: "isEmpty" }
    if (!("items" in when)) {
        const insensitive = when.case === "asciiInsensitive"
        if (when.input.op === "cell") return { ...form, op: when.op, expected: when.expected, insensitive }
        if (when.input.separator === "@" && when.op === "text.eq" && insensitive && isDisplayDomain(when.expected)) {
            return { ...form, op: "email", expected: when.expected }
        }
    }
    // A richer condition must survive an edit to its result without a lossy round trip.
    return { ...form, preserved: when }
}

export function describeCondition(when: DisplayCondition): string {
    if ("items" in when) return "（" + when.items.map(describeCondition).join(when.op === "all" ? " 且 " : " 或 ") + "）"
    if (when.op === "isEmpty") return operators.isEmpty
    const separator = when.input.op === "text.afterOnce" ? when.input.separator : undefined
    const email = separator === "@" && when.op === "text.eq" && when.case === "asciiInsensitive" && isDisplayDomain(when.expected)
    const input = email ? "邮箱域名" : separator ? "唯一的「" + separator + "」后文本" : ""
    return input + operators[when.op] + "「" + when.expected + "」" + (!email && when.case === "asciiInsensitive" ? "（忽略英文大小写）" : "")
}

function condition(form: RuleForm): DisplayCondition {
    if (form.preserved) return form.preserved
    const input = { op: "cell" as const }
    if (form.op === "isEmpty") return { op: "isEmpty", input }
    if (form.op === "email") {
        return { op: "text.eq", input: { op: "text.afterOnce", input, separator: "@" }, expected: form.expected, case: "asciiInsensitive" }
    }
    return { op: form.op, input, expected: form.expected, ...(form.insensitive ? { case: "asciiInsensitive" as const } : {}) }
}

type Proposal = { plan: DisplayPlan; rule: DisplayRule } | { error: string; focus?: "expected" | "value" }

export function proposeDisplayRule(plan: DisplayPlan | undefined, form: RuleForm, id: string, editing: boolean): Proposal {
    if (!form.preserved && form.op !== "isEmpty") {
        if (!form.expected) return { error: "请填写匹配内容。", focus: "expected" }
        if (form.op === "email" && !isDisplayDomain(form.expected)) return { error: "请只填域名，不含 @、斜杠或空格。", focus: "expected" }
        if ([...form.expected].length > displayLimits.literal) return { error: "匹配内容最多 256 个字符。", focus: "expected" }
    }
    if (!form.value.trim()) return { error: "请填写满足条件时要显示的文字。", focus: "value" }
    if ([...form.value].length > displayLimits.literal) return { error: "显示结果最多 256 个字符。", focus: "value" }
    return proposeRule(plan, { when: condition(form), then: { op: "literal", value: form.value } }, id, editing)
}

// Templates and compiler results provide content, never the target column's identity.
export function proposeRule(plan: DisplayPlan | undefined, content: Pick<DisplayRule, "when" | "then">, id: string, editing: boolean): Proposal {
    const rule: DisplayRule = { id, when: content.when, then: content.then }
    const conflict = plan?.rules.findIndex((entry) => entry.id !== id && conditionKey(entry.when) === conditionKey(rule.when))
    if (conflict !== undefined && conflict >= 0) return { error: "第 " + (conflict + 1) + " 条已使用此条件，请修改原规则。" }
    try {
        const next = changeDisplayPlan(plan, { kind: editing ? "replace" : "add", rule })
        if (!next || planKey(next) === planKey(plan)) return { error: "规则没有变化。" }
        return { plan: next, rule }
    } catch (error) {
        if (error instanceof Error && error.name !== "ZodError") return { error: error.message }
        return { error: "规则过长或包含不支持的字符，请缩短文字或调整条件。" }
    }
}
