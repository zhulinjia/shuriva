import { conditionKey, displayPlanSchema, displayRuleSchema, foldAscii } from "../schemas/workspace-blocks/display-plan.js"
import type { DisplayCondition, DisplayPlan, DisplayRule } from "../schemas/workspace-blocks/display-plan.js"

export type DisplayChange = { kind: "add" | "replace"; rule: DisplayRule } | { kind: "remove"; id: string }

function covers(a: DisplayCondition, b: DisplayCondition): boolean {
    if (conditionKey(a) === conditionKey(b)) return true
    if ("items" in b) {
        return b.op === "all" ? b.items.some((child) => covers(a, child)) : b.items.every((child) => covers(a, child))
    }
    if ("items" in a) {
        return a.op === "all" ? a.items.every((child) => covers(child, b)) : a.items.some((child) => covers(child, b))
    }
    if (a.op === "isEmpty" || b.op === "isEmpty") return false
    if (JSON.stringify(a.input) !== JSON.stringify(b.input) || (a.case !== "asciiInsensitive" && b.case === "asciiInsensitive")) return false
    const left = a.case === "asciiInsensitive" ? foldAscii(a.expected) : a.expected
    const right = a.case === "asciiInsensitive" ? foldAscii(b.expected) : b.expected
    switch (a.op) {
        case "text.eq": return b.op === "text.eq" && left === right
        case "text.contains": return right.includes(left)
        case "text.startsWith": return (b.op === "text.startsWith" || b.op === "text.eq") && right.startsWith(left)
        case "text.endsWith": return (b.op === "text.endsWith" || b.op === "text.eq") && right.endsWith(left)
    }
}

export function assertReachable(plan: DisplayPlan) {
    for (const [index, rule] of plan.rules.entries()) {
        const prior = plan.rules.findIndex((other, i) => i < index && covers(other.when, rule.when))
        if (prior >= 0) throw new Error(`第 ${index + 1} 条规则已被第 ${prior + 1} 条覆盖，请修改已有规则。`)
    }
}

export function changeDisplayPlan(plan: DisplayPlan | undefined, change: DisplayChange): DisplayPlan | undefined {
    const rules = plan ? displayPlanSchema.parse(plan).rules : []
    if (change.kind === "remove") {
        const index = rules.findIndex((entry) => entry.id === change.id)
        if (index < 0) throw new Error("未找到要删除的显示规则，请刷新后重试。")
        rules.splice(index, 1)
    } else {
        const rule = displayRuleSchema.parse(change.rule)
        const index = rules.findIndex((entry) => entry.id === rule.id)
        if (change.kind === "replace") {
            if (index < 0) throw new Error("未找到要替换的显示规则，请刷新后重试。")
            rules[index] = rule
        } else {
            const prior = rules.find((entry) => conditionKey(entry.when) === conditionKey(rule.when))
            if (prior?.then.value === rule.then.value) return plan
            if (prior) throw new Error("相同条件已有其他显示内容，请编辑原规则。")
            if (index >= 0) throw new Error("规则编号重复。")
            rules.push(rule)
        }
    }
    if (!rules.length) return undefined
    const next = displayPlanSchema.parse({ ...plan, version: 1, rules })
    assertReachable(next)
    return next
}
