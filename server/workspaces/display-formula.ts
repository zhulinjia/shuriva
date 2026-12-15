import { randomUUID } from "node:crypto"
import { Environment, ParseError, TypeError as CelTypeError, type ASTNode } from "@marcbachmann/cel-js"
import { displayLimits, isDisplayDomain, displayRuleSchema, type DisplayCondition, type DisplayRule, type textOperators } from "../../shared/schemas/workspace-blocks/display-plan.js"

type Result = { ok: true; rule: DisplayRule } | { ok: false; message: string; line: number; column: number }
type Operator = typeof textOperators[number]
type TextInput = Extract<DisplayCondition, { op: Operator }>["input"]
const methods = new Map<string, Operator>([
    ["startsWith", "text.startsWith"], ["endsWith", "text.endsWith"], ["contains", "text.contains"],
])
const ascii = new Map<string, Operator>([
    ["asciiEq", "text.eq"], ["asciiStartsWith", "text.startsWith"], ["asciiEndsWith", "text.endsWith"], ["asciiContains", "text.contains"],
])
const names = new Set(["v1", "isEmpty", "emailDomain", "afterOnce", ...methods.keys(), ...ascii.keys()])

// These signatures are exclusively for CEL's type checker. Only the shared
// display-rule interpreter may read cells or execute the resulting plan.
function unavailable(): never {
    throw new Error("不支持直接执行表达式。")
}
const types = new Environment({
    unlistedVariablesAreDyn: false, enableOptionalTypes: false,
    limits: { maxAstNodes: 64, maxDepth: 16, maxListElements: 0, maxMapEntries: 0, maxCallArguments: 2 },
}).registerVariable("v1", "string")
    .registerFunction("isEmpty(string): bool", unavailable)
    .registerFunction("emailDomain(string, string): bool", unavailable)
    .registerFunction("afterOnce(string, string): string", unavailable)
for (const name of ascii.keys()) types.registerFunction(name + "(string, string): bool", unavailable)

class FormulaIssue extends Error {
    readonly offset: number
    constructor(offset: number, message: string) {
        super(message)
        this.offset = offset
    }
}

// Bound recursive grammar before entering the parser. Reject unary operators,
// additional ternaries, macros and collections without interpreting string contents.
function preflight(source: string) {
    if (source.length > 2048 || Buffer.byteLength(source) > 2048) throw new FormulaIssue(0, "表达式不能超过 2048 字节。")
    const stack: number[] = []
    let ternary = false
    const identifier = /[a-zA-Z_][a-zA-Z_0-9]*/y
    for (let i = 0; i < source.length; i++) {
        const ch = source[i]!
        if (ch === '"' || ch === "'") {
            const start = i
            if (source.startsWith(ch.repeat(3), i)) throw new FormulaIssue(i, "请使用单行文本字面量。")
            while (++i < source.length && source[i] !== ch) {
                if (source[i] === "\\") i++
            }
            if (i >= source.length) throw new FormulaIssue(start, "文本缺少结束引号。")
        } else if (ch === "(") {
            if (stack.length >= displayLimits.depth) throw new FormulaIssue(i, "括号嵌套过深，请简化条件。")
            stack.push(i)
        } else if (ch === ")") {
            if (!stack.length) throw new FormulaIssue(i, "缺少对应的左括号。")
            stack.pop()
        } else if (ch === "?") {
            if (ternary) throw new FormulaIssue(i, "只允许在最外层选择显示结果。")
            ternary = true
        } else if (/[a-zA-Z_]/.test(ch)) {
            identifier.lastIndex = i
            const token = identifier.exec(source)![0]
            if (!names.has(token)) throw new FormulaIssue(i, "请使用本列 v1 和支持的显示函数。")
            i += token.length - 1
        } else if ((ch === "&" || ch === "|" || ch === "=") && source[i + 1] === ch) {
            i++
        } else if (!" \t\r\n.,:".includes(ch)) throw new FormulaIssue(i, "此处仅支持文本、括号和允许的运算符。")
    }
    if (stack.length) throw new FormulaIssue(stack.at(-1)!, "缺少对应的右括号。")
}

function cell(node: ASTNode) {
    if (node.op !== "id" || node.args !== "v1") throw new FormulaIssue(node.start, "此处只能引用当前列 v1。")
    return { op: "cell" } as const
}

function literal(node: ASTNode) {
    if (node.op !== "value" || typeof node.args !== "string" || !node.args.length) {
        throw new FormulaIssue(node.start, "请填写用引号包围的非空文本。")
    }
    if ([...node.args].length > displayLimits.literal || /\p{Cs}/u.test(node.args)) {
        throw new FormulaIssue(node.start, "请使用不超过 256 个字符的有效文本。")
    }
    return node.args
}

function input(node: ASTNode): TextInput {
    if (node.op !== "call" || node.args[0] !== "afterOnce" || node.args[1].length !== 2) return cell(node)
    const args = node.args[1]
    const separator = literal(args[1]!)
    if ([...separator].length !== 1) throw new FormulaIssue(args[1]!.start, "分隔符必须是一个字符。")
    return { op: "text.afterOnce", input: cell(args[0]!), separator }
}

function condition(node: ASTNode, depth = 1): DisplayCondition {
    if (depth > displayLimits.depth) throw new FormulaIssue(node.start, "条件嵌套过深。")
    if (node.op === "&&" || node.op === "||") {
        // CEL parses chains as binary trees. Store one ordered group per operator.
        const pending: ASTNode[] = [node]
        const items: DisplayCondition[] = []
        while (pending.length) {
            const item = pending.pop()!
            if (item.op === node.op) pending.push(item.args[1], item.args[0])
            else items.push(condition(item, depth + 1))
        }
        return { op: node.op === "&&" ? "all" : "any", items }
    }
    if (node.op === "==") return { op: "text.eq", input: input(node.args[0]), expected: literal(node.args[1]) }
    if (node.op === "rcall") {
        const [name, receiver, args] = node.args
        const op = methods.get(name)
        if (op && args.length === 1) return { op, input: input(receiver), expected: literal(args[0]!) }
    }
    if (node.op === "call") {
        const [name, args] = node.args
        if (name === "isEmpty" && args.length === 1) return { op: "isEmpty", input: cell(args[0]!) }
        if (args.length === 2) {
            const expected = literal(args[1]!)
            if (name === "emailDomain") {
                if (!isDisplayDomain(expected)) throw new FormulaIssue(args[1]!.start, "请只填域名，不含 @、斜杠或空格。")
                return { op: "text.eq", input: { op: "text.afterOnce", input: cell(args[0]!), separator: "@" }, expected, case: "asciiInsensitive" }
            }
            const op = ascii.get(name)
            if (op) return { op, input: input(args[0]!), expected, case: "asciiInsensitive" }
        }
    }
    throw new FormulaIssue(node.start, "请使用支持的文本比较或空值判断。")
}

function convert(root: ASTNode): DisplayRule {
    if (root.op !== "?:") throw new FormulaIssue(root.start, '请使用 条件 ? "显示文字" : v1。')
    const [test, hit, fallback] = root.args
    const when = condition(test)
    const value = literal(hit)
    if (!value.trim() || /\p{Cc}/u.test(value)) throw new FormulaIssue(hit.start, "显示结果不能全为空白或含控制字符。")
    cell(fallback)
    const parsed = displayRuleSchema.safeParse({ id: randomUUID(), when, then: { op: "literal", value } })
    if (!parsed.success) throw new FormulaIssue(test.start, "规则过于复杂，请减少条件或嵌套。")
    return parsed.data
}

export function compileDisplayFormula(source: string): Result {
    try {
        preflight(source)
        // A fresh parser avoids retaining the previous request's source in its lexer.
        const parsed = types.clone().parse(source)
        const check = parsed.check()
        if (!check.valid) throw new FormulaIssue(check.error?.range?.start ?? 0, "请检查条件类型和函数参数。")
        return { ok: true, rule: convert(parsed.ast) }
    } catch (error) {
        const offset = error instanceof FormulaIssue ? error.offset : error instanceof ParseError || error instanceof CelTypeError
            ? error.range?.start ?? 0 : 0
        const lines = source.slice(0, offset).split(/\r\n|[\r\n]/)
        const message = error instanceof FormulaIssue ? error.message : "语法有误，请检查括号、引号和运算符。"
        return { ok: false, message, line: lines.length, column: [...lines.at(-1)!].length + 1 }
    }
}
