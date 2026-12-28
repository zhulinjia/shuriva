import { createHash } from "node:crypto"
import type { WriteGrant } from "../../../shared/schemas/database.js"
import { ServiceError } from "../../errors.js"
import { sqlDialect } from "../dialects/sql.js"
import type { CompiledQuery, Datasource, QueryParameter, TableInfo } from "../contracts.js"
import type { Mutation } from "./mutation.js"

export type ChangeRow = Record<string, QueryParameter>
export type WritePlan = {
    operation: Mutation["operation"]
    table: string
    key: string
    select?: CompiledQuery
    sizeCheck?: CompiledQuery
    change: CompiledQuery
    maxRows: number
}
export type Snapshot = { digest: string; rows: ChangeRow[] }

export function unavailableWrite(): never {
    throw new ServiceError("forbidden", "此操作未获授权，请核对数据源、表、写入权限、字段。")
}

function writeKey(table: TableInfo) {
    const keys = table.columns.filter(c => c.primaryKeyPosition)
    const key = keys[0]
    return table.kind === "table" && keys.length === 1 && key?.primaryKeyPosition === 1 && key.nullable === false ? key.name : undefined
}

// Pure capability checks. Neither the shape of a mutation nor model visibility grants a write.
export function validateMutationTarget(table: TableInfo, mutation: Mutation) {
    const key = writeKey(table)
    if (!key) {
        throw new ServiceError("invalid_input", "写入提案需要可核实的普通表和非空单列主键。", "sql_invalid")
    }
    if (mutation.operation === "update" && mutation.columns.includes(key)) {
        throw new ServiceError("invalid_input", "不支持修改主键。请保留原主键，仅更新其他获准字段。", "sql_invalid")
    }
}

export function checkGrant(table: TableInfo, grant: WriteGrant) {
    const key = writeKey(table)
    if (!key || !grant.operations.length || new Set(grant.operations).size !== grant.operations.length ||
        new Set(grant.columns).size !== grant.columns.length ||
        grant.columns.some(name => !table.columns.some(c => c.name === name))) {
        unavailableWrite()
    }
    return key
}

type SavedPredicate = { fields: string[]; predicate: (bind: (value: QueryParameter) => string) => string }

export function bindWrite(source: Datasource, table: TableInfo, grant: WriteGrant, mutation: Mutation,
    saved?: SavedPredicate): WritePlan {
    const key = checkGrant(table, grant)
    validateMutationTarget(table, mutation)
    const { operation, columns, rows, conditions } = mutation
    if (mutation.table !== table.name || !grant.operations.includes(operation) || source.engine === "file" ||
        columns.some(field => !grant.columns.includes(field)) || rows.length > grant.maxRows ||
        conditions.some(c => c.field !== key && !grant.columns.includes(c.field)) ||
        saved?.fields.some(field => field !== key && !grant.columns.includes(field))) unavailableWrite()
    const { parameter, quote, qualifier } = sqlDialect(source)
    const target = qualifier + quote(table.name)
    const sqlite = source.engine === "sqlite"
    const parameters: QueryParameter[] = []
    const bind = (value: QueryParameter) => {
        parameters.push(sqlite && typeof value === "boolean" ? Number(value) : value)
        return parameter(parameters.length)
    }
    const plan = { operation, table: table.name, key, maxRows: grant.maxRows }
    if (operation === "insert") {
        const values = rows.map(row => "(" + row.map(bind).join(", ") + ")").join(", ")
        const sql = `INSERT${sqlite ? " OR ABORT" : ""} INTO ${target} (${columns.map(quote).join(", ")}) VALUES ${values}`
        return { ...plan, change: { sql, parameters } }
    }
    const selectValues: QueryParameter[] = []
    const where = () => {
        const filters = conditions.map(({ field, operator, values }) => {
            if (operator === "IN") return quote(field) + " IN (" + values.map(bind).join(", ") + ")"
            if (!["=", "!=", "<>", ">", ">=", "<", "<=", "IS", "IS NOT"].includes(operator)) unavailableWrite()
            return quote(field) + " " + operator + " " + (values[0] === null ? "NULL" : bind(values[0]!))
        })
        // Reuse the checked SELECT expression, including its dialect-specific
        // numeric casts. Rebinding raw JS numbers could match a different key.
        if (saved) filters.push(saved.predicate(bind))
        return filters.length ? " WHERE " + filters.join(" AND ") : ""
    }
    const fields = [...new Set([key, ...grant.columns])]
    const projection = fields.map(quote).join(", ")
    const tail = ` FROM ${target}${where()} ORDER BY ${quote(key)} LIMIT ${grant.maxRows + 1}`
    const sql = "SELECT " + projection + tail
    const sizes = fields.map(name => {
        const column = quote(name)
        const length = sqlite ? "length(CAST(" + column + " AS BLOB))" :
            source.engine === "postgresql" ? "octet_length(CAST(" + column + " AS TEXT))" : "OCTET_LENGTH(" + column + ")"
        return "COALESCE(" + length + ",0)"
    })
    const sizeCheck = { sql: "SELECT " + sizes.join("+") + " AS row_bytes" + tail, parameters: selectValues }
    selectValues.push(...parameters.splice(0))
    const changes = operation === "delete" ? "DELETE FROM " + target :
        `UPDATE${sqlite ? " OR ABORT" : ""} ${target} SET ` + columns.map((c, i) => quote(c) + " = " + bind(rows[0]![i]!)).join(", ")
    return { ...plan, sizeCheck, select: { sql, parameters: selectValues }, change: { sql: changes + where(), parameters } }
}

export function checkSizes(rows: unknown[]) {
    let total = 0
    for (const value of rows) {
        const { row_bytes } = value as { row_bytes: unknown }
        total += Number(row_bytes)
        if (!Number.isSafeInteger(total) || total > 512000) unavailableWrite()
    }
}

// Include every authorized original value in the comparison. Return only fields shown by the authorization card.
export function snapshot(rows: unknown[], plan: WritePlan, visible: string[]): Snapshot {
    if (rows.length > plan.maxRows) throw new ServiceError("invalid_input", "影响行数超出授权上限，请缩小范围。")
    const digest = createHash("sha256")
    const projected = rows.map(item => {
        const row = item as Record<string, unknown>
        if (!Object.hasOwn(row, plan.key) || row[plan.key] == null) unavailableWrite()
        const encoded = JSON.stringify(row, (_, value: unknown) => typeof value === "bigint" ? { bigint: String(value) } : value)
        if (encoded.length > 256000) unavailableWrite()
        digest.update(encoded)
        return Object.fromEntries(visible.map(field => {
            const value = row[field]
            if (value instanceof Date) return [field, value.toISOString()]
            if (typeof value === "bigint") return [field, value.toString()]
            if (value !== null && typeof value !== "boolean" && typeof value !== "string" && typeof value !== "number") unavailableWrite()
            return [field, value]
        }))
    })
    return { digest: digest.digest("hex"), rows: projected }
}
