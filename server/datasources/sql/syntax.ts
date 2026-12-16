import parserPackage from "node-sql-parser/build/mysql.js"
import { ServiceError } from "../../errors.js"
import type { QueryParameter } from "../contracts.js"

const parser = new parserPackage.Parser()
export type Node = Record<string, unknown>

export function reject(message = "该 SQL 包含不支持的语法，请简化后重试。"): never {
    throw new ServiceError("invalid_input", message, "sql_invalid")
}

// Treat the parser's dialect-specific, partially typed tree as untrusted input.
// Every consuming visitor explicitly lists accepted clauses. No AST is stringified into SQL.
export function node(input: unknown, keys?: string): Node {
    if (!input || typeof input !== "object" || Array.isArray(input)) reject()
    const item = input as Node
    if (keys) {
        const allowed = keys.split(" ")
        if (Object.keys(item).some(key => item[key] != null && !allowed.includes(key))) reject()
    }
    return item
}

export function list(input: unknown, max = 100, min = 1): unknown[] {
    if (!Array.isArray(input) || input.length < min || input.length > max) reject()
    return input
}

export function identifier(input: unknown) {
    if (typeof input !== "string" || !input.trim() || input.length > 255 || /\p{Cc}/u.test(input) ||
        ["__proto__", "constructor", "prototype", "*"].includes(input.toLowerCase())) reject("请使用有效、明确的字段名或别名。")
    return input
}

export function literal(input: unknown): QueryParameter {
    const { type, value } = node(input, "type value parentheses")
    if (type === "null") return null
    if (type === "bool" && typeof value === "boolean") return value
    if (type === "single_quote_string" && typeof value === "string" && value.length <= 4000) return value.replaceAll("''", "'")
    if (type === "number") {
        const number = Number(value)
        if (Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number))) return number
    }
    reject("请使用文本、可精确表示的数字、布尔值或 NULL，大整数请用单引号。")
}

function normalize(sql: string) {
    if (!sql.trim() || sql.length > 8192 || /[\0\\\p{Surrogate}]/u.test(sql)) reject("SQL 不能为空、包含反斜杠或超过 8192 个字符。")
    let depth = 0
    let count = 0
    // One portable input grammar. Accept standard or backtick identifiers and SQL doubled single quotes.
    const result = sql.trim().replace(/;$/, "").replace(/'(?:[^']|'')*'|"[^"`]*"|`[^`]*`|--|\/\*|[;'"`#()]|(?:\d+\.\d*|\.\d+)[\w$]*|[\w$]+|[^\s]/gu, token => {
        if (++count > 800 || (token === "(" && ++depth > 16) || (token === ")" && --depth < 0)) reject("SQL 过于复杂或括号不匹配。")
        // The parser can silently round long decimals before emitting a number node.
        if (/^(?:\d|\.\d)/.test(token) && (!/^\d+(?:\.\d+)?$/.test(token) ||
            (token.includes(".") && token.replace(".", "").replace(/^0+/, "").length > 15))) {
            reject("数值精度过高或格式不支持，请改用单引号传入精确数值。")
        }
        if (["--", "/*", "#", ";", "'", '"', "`"].includes(token)) reject("仅支持单条 SQL，不支持注释或未闭合的引号。")
        return token.startsWith('"') ? "`" + token.slice(1, -1) + "`" : token
    })
    if (depth) reject()
    return result
}

export function parseStatement(sql: string) {
    const normalized = normalize(sql)
    try {
        const ast = node(parser.astify(normalized, { database: "MySQL" }))
        if (!["select", "insert", "update", "delete"].includes(String(ast.type))) reject()
        return ast
    } catch (error) {
        if (error instanceof ServiceError) throw error
        reject("SQL 语法不支持，请检查表名、字段和括号。")
    }
}
