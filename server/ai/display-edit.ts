import { randomUUID } from "node:crypto"
import { planKey } from "../../shared/display-plan/document.js"
import { changeDisplayPlan, type DisplayChange } from "../../shared/display-plan/edit.js"
import { foldAscii, isDisplayDomain, type DisplayCondition, type DisplayPlan } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { matchesNamedTable, mentionedColumns } from "./display-evidence.js"
import type { DisplayReferences } from "./display-scope.js"
import type { EditPlan } from "./schemas/edit-plan.js"

type Action = Extract<EditPlan["actions"][number], { kind: "displayRule" }>
export type PendingDisplay = { anchor: string; partial?: Action }
type Response = { kind: "draft"; mode: "edit"; document: WorkspaceDocument; presentation: "live" }
    | { kind: "question"; text: string; options: []; partial?: Action } | { kind: "text"; text: string; refs: [] }

function ask(text: string): Response {
    return { kind: "question", text, options: [] }
}

const quotes = [["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ['"', '"'], ["'", "'"], ["`", "`"]] as const
const negative = /(?:不要|不必|不用|不想|不需要|禁止|不是|并非|不等于|不含|不包含|不为|请勿|别(?:再|把|替换|动|显示|改|换|标|删除|移除)|不能|\b(?:never|not|without|don't)\b)/i
const clauses = /[，,。；;！？!?\n]/u

// Quoted output text is never evidence for an extra operation.
function withoutLiterals(text: string) {
    return text.replace(/“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu, " ")
}

// A model supplies the intent. Verify its literal spans in the current utterance,
// avoiding a substring of a longer identifier, address, number or quoted value.
function takeLiteral(text: string, literal: string, result: boolean, insensitive = false, domain = false) {
    if (!literal) return
    const source = insensitive ? foldAscii(text) : text
    const needle = insensitive ? foldAscii(literal) : literal
    for (let i = source.indexOf(needle); i !== -1; i = source.indexOf(needle, i + 1)) {
        const before = text.slice(0, i)
        const after = text.slice(i + literal.length)
        const prefix = domain && before.endsWith("@") ? before.slice(0, -1) : before
        const quoted = quotes.some(([open, close]) => prefix.endsWith(open) && after.startsWith(close))
        const context = prefix.slice(-96).split(clauses).at(-1)!.replace(/[“‘「"'`\s]+$/u, "")
        if (negative.test(context)) continue
        if (result && /(?:包含|等于|匹配|域名|开头|结尾)(?:是|为)?$/.test(context)) continue
        if (!result && /(?:显示|展示|替换|改为|换成)(?:为|成)?$/.test(context)) continue
        if (!quoted) {
            if (quotes.some(([open, close]) => prefix.endsWith(open) || after.startsWith(close))) continue
            if (/[\w.+@-]$/.test(prefix) || /^(?:[\w+@-]|\.[\w.-])/.test(after)) continue
            if (domain && (/[/\\]$/.test(prefix) || /^[/\\]/.test(after))) continue
            if (/^\p{Script=Han}/u.test(literal) && /\p{Script=Han}$/u.test(prefix)
                && !/(?:等于|是|含|为|有|用|把|成|到|显示|替换|展示|或|和|与|叫)$/.test(prefix)) continue
            if (/\p{Script=Han}$/u.test(literal) && /^\p{Script=Han}/u.test(after)
                && !/^(?:的|时|就|则|都|开头|结尾|或|且|并|改|显示|换|用|占位|即可|吧)/.test(after)) continue
        }
        // One occurrence cannot authorize a second constant in an unrelated slot.
        return prefix + " " + after
    }
}

function emailMatchMode(text: string) {
    const words = withoutLiterals(text)
    const sensitive = /(?<!不)区分(?:英文)?大小写|大小写敏感|\bcase[- ]sensitive\b/i.test(words)
    const contains = /包含|含有|\bcontains?\b/i.test(words)
    const suffix = /结尾|后缀|末尾|\bends? with\b/i.test(words)
    return { sensitive, contains, suffix }
}

function compileConditions(action: Action, text: string | undefined) {
    const conditions = action.conditions
    if (!conditions?.length || (conditions.length > 1 && !action.join)) return
    const items: DisplayCondition[] = []
    const cell = { op: "cell" } as const
    for (const { operator, value, ignoreCase } of conditions) {
        if (operator === "isEmpty") {
            if (value !== undefined || ignoreCase) return
            if (text !== undefined) {
                const evidence = withoutLiterals(text)
                if (!/(?:为空|空值|空白|空的|缺失|未填的|\b(?:empty|null|blank)\b)/i.test(evidence)
                    || /(?:非空|不为空|不为\s*null|\bnot\s+(?:empty|null)\b)/i.test(evidence)) return
            }
            items.push({ op: "isEmpty", input: cell })
            continue
        }
        if (!value) return
        const domain = operator === "emailDomain"
        const expected = domain ? value.replace(/^@/, "") : value
        if (domain && !isDisplayDomain(expected)) return
        const insensitive = domain || !!ignoreCase
        if (text !== undefined) {
            const { sensitive, contains, suffix } = emailMatchMode(text)
            if (domain && (sensitive || (contains && conditions.length === 1))) return
            const address = foldAscii(text).includes("@" + foldAscii(value.replace(/^@/, "")))
            if (!domain && address) {
                if (!value.startsWith("@") || (operator === "contains" ? !contains : operator !== "endsWith" || !suffix || contains)) return
            } else if (!domain && /域名|\bdomain\b/i.test(text) && value.includes(".")) return
            if (!domain && ignoreCase && !/(?:忽略|不区分).{0,6}大小写|case[- ]insensitive/i.test(text)) return
            const remaining = takeLiteral(text, expected, false, insensitive, domain)
            if (remaining === undefined) return
            text = remaining
        }
        if (domain) {
            items.push({ op: "text.eq", input: { op: "text.afterOnce", input: cell, separator: "@" }, expected, case: "asciiInsensitive" })
        } else {
            items.push({ op: `text.${operator}`, input: cell, expected, ...(insensitive ? { case: "asciiInsensitive" as const } : {}) })
        }
    }
    return items.length === 1 ? items[0]! : { op: action.join!, items }
}

function takeResult(text: string, value: string) {
    const remaining = takeLiteral(text, value, true)
    if (remaining !== undefined) return remaining
    if (!/^(?:-|—|——|–|－)$/.test(value)) return
    const dash = /(?:短横线|短横杠|横杠|破折号|减号|\b(?:hyphen|dash)\b)/i
    if (text.split(clauses).some((part) => !negative.test(part) && dash.test(part))) return text.replace(dash, " ")
}

// The target and condition have already been checked in the signed question.
// A standalone literal answer needs no further guess about the column or source.
export function literalDisplayAnswer(partial: Action, instruction: string): Action | undefined {
    if (!partial.conditions || partial.result !== undefined) return
    const text = instruction.trim().replace(/^(?:显示|展示|替换|换|改)(?:为|成)\s*/, "")
    let result: string | undefined
    for (const [open, close] of quotes) {
        if (text.startsWith(open) && text.indexOf(close, 1) === text.length - 1) {
            result = text.slice(1, -1)
            break
        }
    }
    if (takeResult(text, "-") === " ") result = "-"
    if (!result || [...result].length > 256) return
    return { kind: "displayRule", operation: "add", field: partial.field, targetId: partial.targetId, result }
}

function removalRequested(instruction: string) {
    const removal = /删除|删掉|移除|去掉|取消|撤销|撤掉|清除|改回|恢复|还原|\b(?:remove|delete|undo|revert)\b/i
    const target = /(?:规则|替换|占位|原文|原值|原样|第.{1,4}条|这条|那条|\b(?:rule|replacement|placeholder)\b)/i
    return withoutLiterals(instruction).split(clauses).some((part) => removal.test(part) && target.test(part)
        && !negative.test(part) && !/保留|别|不|勿|所有|全部|颜色|样式|底色|高亮|\ball\b/i.test(part))
}

// A suffix beginning at the address separator is a domain in an explicit email
// request. Normalize before both compilation and the independent effect check.
export function normalizeDisplayAction(action: Action, instruction: string): Action {
    // Never let a guessed result discard the verified condition of a new rule.
    if (action.operation === "add" && action.conditions && action.result !== undefined &&
        takeResult(instruction, action.result) === undefined) {
        action = { ...action, result: undefined }
    }
    if (!action.conditions?.some((item) => item.operator === "endsWith") ||
        !/邮箱|邮件地址|域名|\be-?mail\b/i.test(withoutLiterals(instruction))) return action
    const { sensitive, contains, suffix } = emailMatchMode(instruction)
    if (!suffix || contains || sensitive) return action
    const conditions = action.conditions.map((item) => {
        if (item.operator !== "endsWith" || !item.value) return item
        const value = item.value.replace(/^@/, "")
        if (!isDisplayDomain(value) || !foldAscii(instruction).includes("@" + foldAscii(value))) return item
        return { operator: "emailDomain" as const, value }
    })
    return { ...action, conditions }
}

// Only a verified, encrypted partial add from the same editing scope can supply
// the missing side. Never take old constants from client prose or a model guess.
export function completeDisplayAction(action: Action, partial?: Action): Action | undefined {
    if (!partial || (action.conditions && action.result !== undefined)) return action
    if (action.operation !== "add" || action.ruleRef || action.targetId !== partial.targetId || action.field !== partial.field) return
    if (partial.conditions && !action.conditions && !action.join && action.result !== undefined) return { ...partial, result: action.result }
    if (partial.result && action.conditions && action.result === undefined) return { ...action, result: partial.result }
}

// A valid handle proves membership only. Require independent evidence of
// position, column or the last acknowledged edit whenever several handles exist.
function confirmsRule(action: Action, text: string, plan: DisplayPlan, refs: DisplayReferences, named: boolean) {
    const ref = action.ruleRef && refs.get(action.ruleRef)
    if (!ref || ref.componentId !== action.targetId || ref.field !== action.field) return
    const index = plan.rules.findIndex((rule) => rule.id === ref.ruleId)
    if (index < 0) return
    const request = withoutLiterals(text)
    const ordinal = /第\s*(\d+|[一二三四五六七八九十])\s*条/g
    const positions = [...request.matchAll(ordinal)]
    const remaining = request.replace(ordinal, "")
    if (positions.length > 1 || /(?:几|多|[两二三四五六七八九十]|\d+)\s*条|(?:[这那]些|所有|全部|多个)(?:的)?(?:显示)?规则|\brules\b/i.test(remaining)) return
    const number = positions[0]?.[1]
    if (number && Number(number) !== index + 1 && number !== "一二三四五六七八"[index]) return
    const recent = /刚才|刚刚|上次|上一(?:轮|次)|前一轮|\b(?:last|recent|previous)\b/i.test(request)
    const pointing = /[这那](?:一)?(?:条|类|个)|\b(?:this|that)\b/i.test(request)
    if (recent || (pointing && refs.size > 1)) return ref.recent ? plan.rules[index] : undefined
    if (plan.rules.length > 1 && !number) return
    if (refs.size > plan.rules.length) {
        if (!named ||
            [...refs.values()].some((item) => item.field === ref.field && item.componentId !== ref.componentId)) return
    }
    return plan.rules[index]
}

function compileChange(action: Action, text: string, plan: DisplayPlan | undefined, refs: DisplayReferences,
    partial: Action | undefined, named: boolean): DisplayChange | undefined {
    const prior = plan && confirmsRule(action, text, plan, refs, named)
    if (action.operation === "add" ? action.ruleRef !== undefined : !prior) return
    if (action.operation === "remove") {
        if (action.conditions || action.join || action.result !== undefined || !removalRequested(text)) return
        return { kind: "remove", id: prior!.id }
    }
    if (!action.conditions && (action.join || action.result === undefined)) return
    const remaining = action.result === undefined || partial?.result !== undefined ? text : takeResult(text, action.result)
    if (remaining === undefined) return
    const when = action.conditions ? compileConditions(action, partial?.conditions ? undefined : remaining) : prior?.when
    if (!when) return
    const value = action.result ?? prior?.then.value
    if (!value) return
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

export function applyDisplayEdit(
    document: WorkspaceDocument, action: Action, instruction: string, refs: DisplayReferences, partial?: Action,
): Response {
    const table = document.components.find((item) => item.id === action.targetId)
    const query = table?.type === "table" && document.queries.find((item) => item.id === table.queryId)
    const field = action.field
    if (table?.type !== "table" || !query || !query.fields.includes(field)) return ask("请指定当前表格中的一个查询结果列。")
    const column = table.columns?.find((item) => item.field === field)
    if (column?.hidden) return ask("该列已隐藏，请先显示此列再调整规则。")
    if (/(?:只|仅)(?:去掉|替换|修改|删(?:除)?)(?:后缀|前缀|域名)|(?:后缀|前缀|域名)替换成/.test(withoutLiterals(instruction))) {
        return ask("当前规则会替换整个单元格的显示文字。是否需要保留原文的一部分？")
    }
    if (withoutLiterals(instruction).split(clauses).some((part) => !negative.test(part) && !/不影响|不改变|不改/.test(part)
        && /导出|写入|改库|更新数据库|修改原值|过滤|筛选|只保留|\b(?:export|database|filter)\b/i.test(part))) {
        return ask("显示规则只影响本表显示和复制。是否只修改显示，保留查询、原始数据和导出内容？")
    }
    if (action.operation !== "remove" && /(?:保持|保留)(?:原有|原来|原始)?(?:显示内容|原文|显示文字|文字不变)|(?:别|不要|禁止|不许|请勿|不用)(?:再)?(?:替换|改动?显示|换成)/.test(withoutLiterals(instruction))) {
        return ask("已保留原有显示文字。请确认是否只需要调整样式。")
    }
    const context = action.result ? takeResult(instruction, action.result) ?? instruction : instruction
    if (!matchesNamedTable(context, document, table.id)) return ask("无法唯一确认要操作的表格，请指定表格标题和列名。")
    const named = mentionedColumns(context, query.fields, table.columns)
    if (named.size > 1 || (named.size && !named.has(field))) return ask("无法唯一确认要操作的列，请指定一个列名。")
    const current = column?.displayPlan
    if (action.operation === "add" && !action.ruleRef && Buffer.byteLength(JSON.stringify(action)) <= 6144) {
        const target = "「" + table.title + "」的「" + (column?.label ?? field) + "」列"
        if (action.conditions && action.result === undefined && compileConditions(action, instruction)) {
            return { kind: "question", text: target + "满足这个条件时，整格显示什么文字？", options: [], partial: action }
        }
        if (!action.conditions && !action.join && action.result && takeResult(instruction, action.result) !== undefined) {
            return { kind: "question", text: target + "满足什么条件时才替换显示文字？", options: [], partial: action }
        }
    }
    const change = compileChange(action, instruction, current, refs, partial, named.has(field))
    if (!change) {
        if (action.operation === "remove") return ask("要移除哪一条显示规则？请确认规则序号。")
        if (action.operation === "replace") return ask("请指定要修改的规则和新内容。只改显示文字时可以保留原条件。")
        return ask("请说明这一列在什么条件下、整格需要显示什么文字。")
    }
    let next: DisplayPlan | undefined
    try {
        next = changeDisplayPlan(current, change)
    } catch {
        return ask("显示条件重复、被前序规则覆盖或超出限制。请调整条件，或指定要修改的已有规则。")
    }
    if (planKey(next) === planKey(current)) return { kind: "text", text: "该列已按此规则显示，未重复保存。", refs: [] }

    return updateDisplayPlan(document, table.id, field, next)
}
