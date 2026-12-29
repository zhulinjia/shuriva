import parserPackage from "node-sql-parser/build/mysql.js"
import postgresPackage from "node-sql-parser/build/postgresql.js"
import sqlitePackage from "node-sql-parser/build/sqlite.js"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { ServiceError } from "../../errors.js"
import type { QueryParameter } from "../contracts.js"
import { sqlLimits } from "./capabilities.js"

const parser = new parserPackage.Parser()
const readers = { mysql: parser, sqlite: new sqlitePackage.Parser(), postgresql: new postgresPackage.Parser() }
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

function normalize(sql: string, engine?: keyof typeof readers, quoted?: Map<string, string>) {
    if (!sql.trim() || sql.length > sqlLimits.maxLength || /[\0\\\p{Surrogate}]/u.test(sql))
        reject("SQL 不能为空、包含反斜杠或超过 " + sqlLimits.maxLength + " 个字符。")
    let marker = "__shuriva_quoted_"
    while (sql.toLowerCase().includes(marker)) marker += "q"
    let depth = 0
    let count = 0
    let previous = ""
    let before = ""
    // Bound the parser's input lexically. SQL values remain opaque, including strings
    // containing semicolons, placeholders or quoted keywords.
    const result = sql.trim().replace(/;$/, "").replace(/'(?:[^']|'')*'|"(?:[^"`]|"")*"|`(?:[^`]|``)*`|--|\/\*|[;'"`#()]|(?:\d+\.\d*|\.\d+)[\w$]*|[\w$]+|[^\s]/gu, token => {
        if (++count > sqlLimits.tokens || (token === "(" && ++depth > sqlLimits.parenthesesDepth) || (token === ")" && --depth < 0))
            reject("SQL 过于复杂或括号不匹配。")
        // The parser can silently round long decimals before emitting a number node.
        if (/^(?:\d|\.\d)/.test(token) && (!/^\d+(?:\.\d+)?$/.test(token) ||
            (token.includes(".") && token.replace(".", "").replace(/^0+/, "").length > 15))) {
            reject("数值精度过高或格式不支持，请改用单引号传入精确数值。")
        }
        if (["--", "/*", "#", ";", "'", '"', "`"].includes(token)) reject("仅支持单条 SQL，不支持注释或未闭合的引号。")
        // The dialect parsers can silently split an escaped quote into a
        // different identifier and alias. Treat it as one name until binding.
        const mark = token.charAt(0)
        if ((mark === '"' || mark === "`") && token.includes(mark + mark)) {
            if (!quoted || engine === 'mysql' && mark !== "`" || engine === 'postgresql' && mark !== '"') {
                reject("当前方言或操作不支持此标识符引号。")
            }
            const key = marker + quoted.size
            quoted.set(key, identifier(token.slice(1, -1).replaceAll(mark + mark, mark)))
            token = mark + key + mark
        }
        if (!engine) return token.startsWith('"') ? "`" + token.slice(1, -1) + "`" : token
        // The SQLite grammar requires PARTITION BY. An omitted partition is the entire set.
        const unpartitioned = engine === "sqlite" && before === "OVER" && previous === "(" && token.toUpperCase() === "ORDER"
        const named = previous === ":"
        before = previous
        previous = token.toUpperCase()
        if (unpartitioned) return "PARTITION BY NULL ORDER"
        if (engine === "postgresql" && !named && /^[A-Za-z_][\w$]*$/.test(token)) return token.toLowerCase()
        return token
    })
    if (depth) reject()
    return result
}

/** Routing only. A positive result is never sufficient to authorize a statement. */
export function isReadStatement(sql: string) {
    return /^\s*(?:select|with)\b/i.test(sql)
}

export function parseRead(sql: string, engine: DatasourceEngine) {
    const database = engine === "file" ? "sqlite" : engine
    if (database !== "mysql" && database !== "postgresql" && database !== "sqlite") reject("当前来源不支持 SQL。")
    if (!isReadStatement(sql)) reject("查询只允许一条只读 SELECT 或 WITH 查询。")
    const quoted = new Map<string, string>()
    const normalized = normalize(sql, database, quoted)
    try {
        const result = node(readers[database].astify(normalized, { database }))
        function normalizeIdentifiers(value: unknown) {
            if (!value || typeof value !== "object") return
            for (const [key, item] of Object.entries(value)) {
                if (typeof item === "string" && quoted.has(item)) Reflect.set(value, key, quoted.get(item))
                else normalizeIdentifiers(item)
            }
            if (database === "mysql" && "type" in value && value.type === "column_ref" &&
                "table" in value && value.table && typeof value.table === "object") {
                const qualifier = node(value.table, "type value")
                if (qualifier.type !== "backticks_quote_string") reject()
                value.table = identifier(qualifier.value)
            }
        }
        if (quoted.size || database === "mysql") normalizeIdentifiers(result)
        return result
    } catch (error) {
        if (error instanceof ServiceError) throw error
        const location = error instanceof Error && "location" in error ? error.location : undefined
        const start = location && typeof location === "object" && "start" in location ? location.start : undefined
        const point = normalized === sql.trim() && start && typeof start === "object" &&
            "line" in start && typeof start.line === "number" && "column" in start && typeof start.column === "number"
            ? "第 " + start.line + " 行第 " + start.column + " 列附近" : ""
        reject(database + " SQL " + point + "语法无法解析，请核对方言、别名和括号。")
    }
}

// The mutation contract has its own narrow grammar. No read may use this parser.
export function parseStatement(sql: string) {
    const normalized = normalize(sql)
    try {
        const ast = node(parser.astify(normalized, { database: "MySQL" }))
        if (!["insert", "update", "delete"].includes(String(ast.type))) reject("写入仅支持 INSERT、UPDATE 和 DELETE。")
        return ast
    } catch (error) {
        if (error instanceof ServiceError) throw error
        reject("SQL 语法不支持，请检查表名、字段和括号。")
    }
}
