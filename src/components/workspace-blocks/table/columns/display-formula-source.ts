import { DISPLAY_FORMULA_BYTES } from "@shared/schemas/display-formula"
import { isDisplayDomain, type DisplayCondition, type DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"

export const formulaExamples = [
    { id: "domain", label: "指定邮箱域名", source: 'emailDomain(v1, "example.com") ? "-" : v1' },
    { id: "empty", label: "为空时显示", source: 'isEmpty(v1) ? "暂无" : v1' },
    { id: "compound", label: "组合条件", source: 'v1.startsWith("A") && v1.endsWith(".end") ? "-" : v1' },
]

export const formulaFunctions = [
    { name: "emailDomain", label: "完整邮箱域名，忽略英文大小写", text: 'emailDomain(v1, "example.com")' },
    { name: "isEmpty", label: "空值或空字符串", text: "isEmpty(v1)" },
    { name: "v1.startsWith", label: "开头是", text: 'v1.startsWith("内容")' },
    { name: "v1.endsWith", label: "结尾是", text: 'v1.endsWith("内容")' },
    { name: "v1.contains", label: "包含", text: 'v1.contains("内容")' },
    { name: "afterOnce", label: "唯一分隔符后的文字", text: 'afterOnce(v1, "@") == "内容"' },
    { name: "asciiEq", label: "相等，忽略英文大小写", text: 'asciiEq(v1, "内容")' },
    { name: "asciiStartsWith", label: "开头是，忽略英文大小写", text: 'asciiStartsWith(v1, "内容")' },
    { name: "asciiEndsWith", label: "结尾是，忽略英文大小写", text: 'asciiEndsWith(v1, "内容")' },
    { name: "asciiContains", label: "包含，忽略英文大小写", text: 'asciiContains(v1, "内容")' },
]

const insensitive = {
    "text.eq": "asciiEq", "text.startsWith": "asciiStartsWith", "text.endsWith": "asciiEndsWith", "text.contains": "asciiContains",
}

// Print only the supported subset. The compiler flattens adjacent equal
// operators, so do not silently rewrite such an existing structured rule.
function conditionText(when: DisplayCondition): string | undefined {
    if ("items" in when) {
        if (when.items.length < 2 || when.items.some((item) => item.op === when.op)) return
        const parts = when.items.map(conditionText)
        if (parts.some((part) => !part)) return
        return "(" + parts.join(when.op === "all" ? " && " : " || ") + ")"
    }
    if (when.op === "isEmpty") return "isEmpty(v1)"
    const expected = JSON.stringify(when.expected)
    const separator = when.input.op === "text.afterOnce" ? when.input.separator : undefined
    const input = separator ? "afterOnce(v1, " + JSON.stringify(separator) + ")" : "v1"
    if (when.case === "asciiInsensitive") {
        if (separator === "@" && when.op === "text.eq" && isDisplayDomain(when.expected)) {
            return "emailDomain(v1, " + expected + ")"
        }
        return insensitive[when.op] + "(" + input + ", " + expected + ")"
    }
    if (when.op === "text.eq") return input + " == " + expected
    return input + when.op.slice(4) + "(" + expected + ")"
}

export function formulaSource(rule: DisplayRule) {
    const test = conditionText(rule.when)
    if (!test) return
    const source = test + " ? " + JSON.stringify(rule.then.value) + " : v1"
    return new TextEncoder().encode(source).byteLength <= DISPLAY_FORMULA_BYTES ? source : undefined
}

export function insertFunction(source: string, start: number, end: number, name: string) {
    const entry = formulaFunctions.find((item) => item.name === name)
    if (!entry) return
    const prefix = start === end ? source.slice(0, start).match(/[a-zA-Z0-9.]+$/)?.[0] : undefined
    const offset = prefix && name.startsWith(prefix) ? start - prefix.length : start
    const suffix = !source.slice(0, offset).trim() && !source.slice(end).trim() ? ' ? "-" : v1' : ""
    const text = source.slice(0, offset) + entry.text + suffix + source.slice(end)
    const parameter = entry.text.match(/"([^"]+)"/)?.[1]
    const cursor = offset + (parameter ? entry.text.indexOf('"') + 1 : entry.text.length)
    return { text, start: cursor, end: cursor + (parameter?.length ?? 0) }
}

// The server reports 1-based Unicode positions. textarea selection uses UTF-16 offsets.
export function formulaRange(source: string, line: number, column: number) {
    const lines = source.replace(/\r\n?/g, "\n").split("\n")
    const index = Math.min(lines.length - 1, Math.max(0, line - 1))
    const chars = Array.from(lines[index]!)
    const offset = Math.min(chars.length, Math.max(0, column - 1))
    const start = lines.slice(0, index).reduce((n, current) => n + current.length + 1, 0)
        + chars.slice(0, offset).join("").length
    return { start, end: start + (chars[offset]?.length ?? 0) }
}
