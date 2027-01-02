import type Database from "better-sqlite3"
import { ServiceError } from "../../errors.js"
import type { CompiledQuery, PreparedRead } from "../contracts.js"
import { readResultRows } from "../result-rows.js"
import { registerSqliteCalendar } from "./sqlite-calendar.js"

function statement(db: Database.Database, query: CompiledQuery) {
    registerSqliteCalendar(db)
    const read = db.prepare(query.sql)
    if (!read.readonly || !read.reader) throw new ServiceError("invalid_input", "查询必须返回只读结果。", "sql_invalid")
    try { read.bind(...query.parameters.map(value => typeof value === "boolean" ? Number(value) : value)) }
    catch { throw new ServiceError("invalid_input", "请核对占位符数量和参数类型。", "sql_invalid") }
    return read
}

export function prepareStatement(db: Database.Database, query: CompiledQuery): PreparedRead {
    return {
        columns: statement(db, query).columns().map(({ name, type }) => ({ name, type: type ?? undefined })),
        parameterCount: query.parameters.length,
    }
}

export function executeStatement(db: Database.Database, query: CompiledQuery, expectedFields?: readonly string[]) {
    const read = statement(db, query)
    if (expectedFields) {
        const columns = read.columns()
        if (columns.length !== expectedFields.length || columns.some(({ name }, index) => name !== expectedFields[index])) {
            throw new ServiceError("invalid_input", "查询输出与组件绑定不一致。", "sql_invalid")
        }
    }
    const rows = read.safeIntegers().iterate() as Iterable<Record<string, unknown>>
    return readResultRows(rows, query.resultBudget)
}
