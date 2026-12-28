import { randomUUID } from "node:crypto"
import { planKey } from "../../shared/display-plan/document.js"
import { changeDisplayPlan, type DisplayChange } from "../../shared/display-plan/edit.js"
import { isDisplayDomain, type DisplayCondition, type DisplayPlan } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { DisplayReferences } from "./display-scope.js"
import type { EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import type { Feedback } from "./validation-feedback.js"

type Action = Extract<EditPlan["actions"][number], { kind: "displayRule" }>
export type PendingDisplay = { anchor: string; partial?: Action }
type Response = { kind: "draft"; mode: "edit"; document: WorkspaceDocument; presentation: "live" }
    | { kind: "question"; text: string; options: []; partial?: Action } | { kind: "text"; text: string; refs: [] }

function ask(text: string): Response {
    return { kind: "question", text, options: [] }
}

function compileConditions(action: Action) {
    const conditions = action.conditions
    if (!conditions?.length || (conditions.length > 1 && !action.join)) return
    const items: DisplayCondition[] = []
    const cell = { op: "cell" } as const
    for (const { operator, value, ignoreCase } of conditions) {
        if (operator === "isEmpty") {
            if (value !== undefined || ignoreCase) return
            items.push({ op: "isEmpty", input: cell })
            continue
        }
        if (!value) return
        const domain = operator === "emailDomain"
        const expected = domain ? value.replace(/^@/, "") : value
        if (domain && !isDisplayDomain(expected)) return
        const insensitive = domain || !!ignoreCase
        if (domain) {
            items.push({ op: "text.eq", input: { op: "text.afterOnce", input: cell, separator: "@" }, expected, case: "asciiInsensitive" })
        } else {
            items.push({ op: `text.${operator}`, input: cell, expected, ...(insensitive ? { case: "asciiInsensitive" as const } : {}) })
        }
    }
    return items.length === 1 ? items[0]! : { op: action.join!, items }
}

// Only a verified, encrypted partial add from the same editing scope can supply
// the missing side. Never take old constants from client prose or a model guess.
export function completeDisplayAction(action: Action, partial?: Action): Action | undefined {
    if (!partial) return action
    if (action.operation !== "add" || action.ruleRef || action.rulePosition || action.targetId !== partial.targetId ||
        action.field !== partial.field) return
    if (action.conditions && action.result !== undefined) return action
    if (partial.conditions && !action.conditions && !action.join && action.result !== undefined) {
        return { ...partial, result: action.result }
    }
    if (partial.result && action.conditions && action.result === undefined) {
        return { ...action, result: partial.result }
    }
}

// Membership and the selected position are independent. A valid handle for
// another rule cannot satisfy a request for the last acknowledged change.
function confirmsRule(action: Action, plan: DisplayPlan, refs: DisplayReferences) {
    const ref = action.ruleRef && refs.get(action.ruleRef)
    if (!ref || ref.componentId !== action.targetId || ref.field !== action.field) return
    const index = plan.rules.findIndex((rule) => rule.id === ref.ruleId)
    if (index < 0 || (action.rulePosition === "recent" ? !ref.recent : action.rulePosition !== index + 1)) return
    return plan.rules[index]
}

function issue(key: string, reason: string): Feedback {
    return { code: "invalid_display_rule", path: ["actions", 0, key], reason }
}

function compileChange(action: Action, plan: DisplayPlan | undefined, refs: DisplayReferences): DisplayChange | Feedback {
    const prior = plan && confirmsRule(action, plan, refs)
    if (action.operation === "add" ? action.ruleRef !== undefined || action.rulePosition !== undefined : !prior) {
        return issue("ruleRef", "新增时省略引用，修改或移除时使用本轮同一目标的 ruleRef 和匹配的 rulePosition。")
    }
    if (action.operation === "remove") {
        if (action.conditions || action.join || action.result !== undefined) {
            return issue("operation", "移除已有规则时不能附带新条件或结果。")
        }
        return { kind: "remove", id: prior!.id }
    }
    if (!action.conditions && (action.join || action.result === undefined)) {
        return issue("conditions", "没有条件时省略 join，至少提交要变更的条件或结果。")
    }
    const when = action.conditions ? compileConditions(action) : prior?.when
    if (!when) return issue("conditions", "检查运算符和条件值。isEmpty 省略值，多项需指定 join。")
    const value = action.result ?? prior?.then.value
    if (!value) return issue("result", "新增规则缺少显示结果。")
    return { kind: action.operation, rule: { id: prior?.id ?? randomUUID(), when, then: { op: "literal", value } } }
}

function updateDisplayPlan(document: WorkspaceDocument, tableId: string, field: string, next?: DisplayPlan): Response {
    const draft = structuredClone(document)
    const target = draft.components.find((item) => item.id === tableId)
    if (target?.type !== "table") return ask("请重新选择要修改的表格。")
    const columns = target.columns ?? []
    const entry = columns.find((item) => item.field === field)
    if (next) {
        if (entry) entry.displayPlan = next
        else columns.push({ field, displayPlan: next })
    } else if (entry) {
        delete entry.displayPlan
        if (Object.keys(entry).length === 1) columns.splice(columns.indexOf(entry), 1)
    }
    if (columns.length) target.columns = columns
    else delete target.columns
    if (!workspaceDocumentSchema.safeParse(draft).success) return ask("工作台无法保存这项显示设置，请简化规则后重试。")
    return { kind: "draft", mode: "edit", presentation: "live", document: draft }
}

function prepareDisplay(
    document: WorkspaceDocument, action: Action, refs: DisplayReferences,
) {
    const table = document.components.find((item) => item.id === action.targetId)
    const query = table?.type === "table" && document.queries.find((item) => item.id === table.queryId)
    const field = action.field
    if (table?.type !== "table" || !query) return issue("targetId", "仅使用本轮可调整的表格组件。")
    const column = table.columns?.find((item) => item.field === field)
    if (!query.fields.includes(field) || column?.hidden) return issue("field", "请使用当前目标的可见输出字段。")
    const current = column?.displayPlan
    if (action.operation === "add" && !action.ruleRef && !action.rulePosition && Buffer.byteLength(JSON.stringify(action)) <= 6144) {
        const target = "「" + table.title + "」的「" + (column?.label ?? field) + "」列"
        if (action.conditions && action.result === undefined && compileConditions(action)) {
            return { partial: action, text: target + "满足这个条件时，整格显示什么文字？" }
        }
        if (!action.conditions && !action.join && action.result) {
            return { partial: action, text: target + "满足什么条件时才替换显示文字？" }
        }
    }
    const change = compileChange(action, current, refs)
    if ("code" in change) return change
    try {
        return { next: changeDisplayPlan(current, change), current }
    } catch {
        return issue("conditions", "条件重复、被前序规则覆盖或超出限制。请检查已有规则及顺序，调整条件或使用对应规则引用。")
    }
}

export function displayFeedback(document: WorkspaceDocument, plan: EditPlan, refs: DisplayReferences,
    pending?: PendingDisplay): Feedback[] | undefined {
    const input = plan.actions[0]
    if (plan.actions.length !== 1 || input?.kind !== "displayRule") {
        return [issue("kind", "一项显示规则必须独立提交，不得混合其他改动。")]
    }
    const action = completeDisplayAction(input, pending?.partial)
    if (!action) return [issue("field", "沿用 pendingDisplay 指定的目标和列，只提交缺少的内容。")]
    const result = prepareDisplay(document, action, refs)
    if ("code" in result) return [result]
}

export function applyDisplayEdit(
    document: WorkspaceDocument, action: Action, refs: DisplayReferences,
): Response {
    const result = prepareDisplay(document, action, refs)
    if ("code" in result) {
        if (result.path[2] === "targetId" || result.path[2] === "field") return ask("请指定当前表格中的一个可见查询结果列。")
        if (action.operation === "remove") return ask("要移除哪一条显示规则？请确认规则序号。")
        if (action.operation === "replace") return ask("请指定要修改的规则和新内容。只改显示文字时可以保留原条件。")
        return ask("请说明这一列在什么条件下、整格需要显示什么文字。")
    }
    if (result.partial) return { kind: "question", text: result.text, options: [], partial: result.partial }
    const { next, current } = result
    if (planKey(next) === planKey(current)) return { kind: "text", text: "该列已按此规则显示，未重复保存。", refs: [] }

    return updateDisplayPlan(document, action.targetId, action.field, next)
}
