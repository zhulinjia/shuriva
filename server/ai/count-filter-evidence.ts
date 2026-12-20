import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceColumn } from "../../shared/schemas/datasource-metadata.js"

type Filter = WorkspaceQuery["filters"][number]

function mentionsLiteral(text: string, literal: string): boolean {
    if (!/^[\w.+-]+$/.test(literal)) {
        if (["'", '"', "`", "「", "“"].some((quote, i) => text.includes(quote + literal + ["'", '"', "`", "」", "”"][i]))) return true
        let index = text.indexOf(literal)
        while (index !== -1) {
            const before = text.slice(0, index)
            const after = text.slice(index + literal.length)
            const startsValue = !/[\p{L}\p{N}_]$/u.test(before) || /(?:为|等于|是|只统计|仅统计|值为|哪些|谁是)$/.test(before)
            // In “只统计待付款订单”, the entity noun follows the complete requested value.
            // Require a complete noun as well, so a name fragment such as “阳光” in “阳光店” cannot match.
            const endsValue = !/^[\p{L}\p{N}_]/u.test(after) || /^的/.test(after) ||
                /^(?:订单|工单|记录|客户|用户|会员|商品|发票|合同|交易|任务|订阅)(?:$|[^\p{L}\p{N}_]|的)/u.test(after)
            if (startsValue && endsValue) return true
            index = text.indexOf(literal, index + literal.length)
        }
        return false
    }
    // Match a complete identifier, number or ISO date, preserving long integers as text.
    // A final sentence period can follow a literal; a decimal point followed by digits cannot.
    // A rolling window length alone cannot establish a stored code on a field.
    const values = /^\d+$/.test(literal)
        ? text.replace(/(?:最近|过去|近)\s*\d+\s*(?:天|日|周|个月|年)|\b(?:last|past)\s+\d+\s+(?:days?|weeks?|months?|years?)\b/giu, " ")
        : text
    const tokens = values.match(/[\w.+-]+/g) ?? []
    return tokens.some((token) => token === literal || token === literal + ".")
}

/** Undefined allows checking older evidence. An explicit refusal stops that search. */
export function nullFilterDecision(text: string, { field, operator }: Filter, fieldDescription = false) {
    // Exclude quoted sentinel strings and distinguish an explicit non-null condition.
    const clauses = text.replace(/(["'`])null\1/gi, "").replace(/非?空(?:字符串|文本)/g, "")
        .split(/[,，;；。]|并且|同时|且|\band\b/i).map((clause) => clause.trim()).filter(Boolean)
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const named = new RegExp("(?<![a-zA-Z0-9_])" + escaped + "(?![a-zA-Z0-9_])\\s*(?:的值)?\\s*", "i")
    const generic = /^(?:只统计|仅统计)?\s*(?:该|本)?字段\s*(?:的值)?\s*/
    // A bare predicate in this column's own note can describe the column.
    // If a clause names a field, require the predicate immediately after that subject.
    const nonNull = /^(?:is\s+)?not\s+null\b|^(?:非空|不为空值?|不是空值|排除\s*(?:null\b|空值))/i
    const isNull = /^(?:(?:is|为|等于|是)\s*)?(?:(?:SQL\s+)?null\b|空值|空(?!白)|缺失值)/i
    if (!fieldDescription && /(?:不要|不需要|不加|取消|去掉|移除|无需|不用)(?:再|设置|添加|任何|所有|全部|额外|固定|这个|该|的|\s)*(?:筛选|过滤|限制)/.test(text)) return false
    const matches = new Set<string>()
    for (const clause of clauses) {
        const subject = named.exec(clause) ?? generic.exec(clause)
        if (!subject && (!fieldDescription || clauses.length !== 1)) continue
        if (subject && /(?:不|取消|去掉|移除|无需|别按|勿按|并非|忽略)/.test(clause.slice(0, subject.index))) return false
        const predicate = subject ? clause.slice(subject.index + subject[0].length) : clause
        if (/^(?:!=|<>|≠)\s*null\b/i.test(predicate)) matches.add("ne")
        else if (nonNull.test(predicate.replace(/^=\s*/, ""))) matches.add("ne")
        else if (isNull.test(predicate.replace(/^=\s*/, ""))) matches.add("eq")
    }
    if (!matches.size) return undefined
    return matches.size === 1 && matches.has(operator)
}

/** Check literals in the instruction or this field's authorized description, never in row samples. */
export function mentionsCountFilterValue(text: string, { value, operator, field }: Filter, fieldDescription = false): boolean {
    if (value === null) {
        return nullFilterDecision(text, { value, operator, field }, fieldDescription) === true
    }
    if (typeof value === "boolean") {
        return mentionsLiteral(text.toLowerCase(), String(value)) || (value ? /为真|真值/ : /为假|假值/).test(text)
    }
    if (typeof value === "string" && !value.trim()) {
        if (!value.length && /空字符串|空文本/.test(text)) return true
        return ["'", '"', "`"].some((quote) => text.includes(quote + value + quote))
    }
    return mentionsLiteral(text, String(value))
}

/** Only an explicit predicate on an unambiguous field establishes a spelled-out zero. */
export function confirmsZero(text: string, filter: Filter, columns: readonly Pick<DatasourceColumn, "name" | "description" | "businessRules">[]) {
    if (filter.value !== 0 || filter.operator !== "eq" || text.split("零").length !== 2 ||
        /不要|不必|无需|取消|忽略|保留|排除|移除|不限|不筛选|清除/.test(text)) return false
    const clauses = text.split(/[，。！？；,;\n]/).flatMap(part => {
        const match = part.match(/^(.*?)(?:等于|为|是|=)\s*零(?=$|的|时|\s)/u)
        return match ? [match[1]!.trim()] : []
    })
    if (clauses.length !== 1) return false
    const subject = clauses[0]!
    const matched = columns.filter(column => {
        const label = column.description?.split(/[，,。；;\n]/)[0]?.trim()
        return subject === column.name || (!!label && label === subject) ||
            column.businessRules?.some(rule => !rule.metric && (rule.label === subject || rule.aliases?.includes(subject)))
    })
    return matched.length === 1 && matched[0]!.name === filter.field
}

/** Defaults are applied automatically, so a negated instruction cannot establish their value. */
export function confirmsControlDefault(statements: readonly string[], field: string, label: string, value: string) {
    const filter = { field, value, operator: "eq" as const }
    for (const text of statements) {
        const clauses = text.split(/[，,。；;！？!?\n]/u)
        const specified = clauses.filter((clause) => /默认|初始|预填|\b(?:default|initial)\b/i.test(clause))
        const supported = (clause: string) => {
            // A named default can directly precede its value in Chinese. Require the complete literal.
            return mentionsCountFilterValue(clause, filter) || clause.split("默认" + label).slice(1)
                .some((tail) => tail.startsWith(value) && mentionsCountFilterValue(tail, filter))
        }
        const denied = (clause: string) => /不要|不必|不需|不设|不应|不能|不想|不使用|取消|清空|移除|禁止|勿|\b(?:no|not|never|without|don't|remove|clear)\b/i.test(clause)
        if (specified.some((clause) => denied(clause) && (supported(clause) || clause.includes(field) || clause.includes(label)))) return false
        if (clauses.some((clause) => !denied(clause) && supported(clause))) return true
        if (specified.some(denied)) return false
    }
    return false
}
