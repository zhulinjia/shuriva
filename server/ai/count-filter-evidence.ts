import type { WorkspaceQuery } from "../../src/shared/workspace-schema.js"

type Filter = WorkspaceQuery["filters"][number]

function mentionsLiteral(text: string, literal: string): boolean {
    if (!/^[\w.+-]+$/.test(literal)) return text.includes(literal)
    // Match a complete identifier, number or ISO date, preserving long integers as text.
    // A final sentence period can follow a literal; a decimal point followed by digits cannot.
    const tokens = text.match(/[\w.+-]+/g) ?? []
    return tokens.some((token) => token === literal || token === literal + ".")
}

/** Check literals in the instruction or this field's authorized description, never in row samples. */
export function mentionsCountFilterValue(text: string, { value, operator }: Filter): boolean {
    if (value === null) {
        // Exclude quoted sentinel strings and distinguish an explicit non-null condition.
        const unquoted = text.replace(/(["'`])null\1/gi, "").replace(/非?空(?:字符串|文本)/g, "")
        const nonNull = /\bnot\s+null\b|非空|不为空值?|不是空值|排除\s*(?:null\b|空值)/i
        if (nonNull.test(unquoted)) return operator === "ne"
        return operator === "eq" && /\bnull\b|空值|为空(?!白)|缺失值/i.test(unquoted)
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
