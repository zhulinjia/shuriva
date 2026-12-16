import { createHash } from "node:crypto"
import type { WriteGrant } from "../../../shared/schemas/database.js"
import { ServiceError } from "../../errors.js"
import { sqlDialect } from "../dialects/sql.js"
import { datasourceFieldType } from "../field-capabilities.js"
import type { CompiledQuery, Datasource, QueryParameter, TableInfo } from "../contracts.js"
import type { Mutation } from "./mutation.js"

export type ChangeRow = Record<string, QueryParameter>
export type WritePlan = {
    operation: Mutation["operation"]
    table: string
    key: string
    select?: CompiledQuery
    sizeCheck?: CompiledQuery
    scope?: WriteGrant["scope"]
    change: CompiledQuery
    maxRows: number
}
export type Snapshot = { digest: string; rows: ChangeRow[] }

export function unavailableWrite(): never {
    throw new ServiceError("forbidden", "此操作未获授权，请核对数据源、表、写入权限、字段和行范围。")
}

export function checkGrant(table: TableInfo, grant: WriteGrant) {
    const keys = table.columns.filter(c => c.primaryKeyPosition)
    const key = keys[0]
    if (table.kind !== "table" || keys.length !== 1 || key?.primaryKeyPosition !== 1 || key.nullable !== false ||
        !grant.operations.length || new Set(grant.operations).size !== grant.operations.length ||
        new Set(grant.columns).size !== grant.columns.length ||
        [...grant.columns, ...(grant.scope ? [grant.scope.field] : [])].some(name => !table.columns.some(c => c.name === name))) {
        unavailableWrite()
    }
    return key.name
}

export function bindWrite(source: Datasource, table: TableInfo, grant: WriteGrant, mutation: Mutation): WritePlan {
    const key = checkGrant(table, grant)
    const { operation, columns, rows, conditions } = mutation
    if (mutation.table !== table.name || !grant.operations.includes(operation) || source.engine === "file" ||
        columns.some(field => !grant.columns.includes(field)) || rows.length > grant.maxRows ||
        conditions.some(c => c.field !== key && !grant.columns.includes(c.field)) ||
        (operation === "update" && (columns.includes(key) || (grant.scope && columns.includes(grant.scope.field))))) unavailableWrite()
    const { parameter, quote, qualifier } = sqlDialect(source)
    const target = qualifier + quote(table.name)
    const sqlite = source.engine === "sqlite"
    const parameters: QueryParameter[] = []
    const bind = (value: QueryParameter) => {
        parameters.push(sqlite && typeof value === "boolean" ? Number(value) : value)
        return parameter(parameters.length)
    }
    const plan = { operation, table: table.name, key, maxRows: grant.maxRows, scope: grant.scope }
    if (operation === "insert") {
        const scope = grant.scope
        if (scope) {
            const field = table.columns.find(c => c.name === scope.field)!
            const type = datasourceFieldType(field.type, source.engine)
            const exact = (type === "text" && typeof scope.value === "string" && !/^char(?:acter)?(?:\(|$)/i.test(field.type)) ||
                (type === "integer" && typeof scope.value === "number" && Number.isSafeInteger(scope.value) && scope.value !== 0)
            if (!exact || rows.some(row => row[columns.indexOf(scope.field)] !== scope.value)) unavailableWrite()
        }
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
        if (grant.scope) filters.push(quote(grant.scope.field) + (grant.scope.value === null ? " IS NULL" : " = " + bind(grant.scope.value)))
        return filters.length ? " WHERE " + filters.join(" AND ") : ""
    }
    const projection = table.columns.map(c => quote(c.name)).join(", ")
    const tail = ` FROM ${target}${where()} ORDER BY ${quote(key)} LIMIT ${grant.maxRows + 1}`
    const sql = "SELECT " + projection + tail
    if (table.columns.length > 200) unavailableWrite()
    const sizes = table.columns.map(({ name }) => {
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

// Include every available original value in the comparison. Return only fields shown by the authorization card.
export function snapshot(rows: unknown[], plan: WritePlan, visible: string[]): Snapshot {
    if (rows.length > plan.maxRows) throw new ServiceError("invalid_input", "影响行数超出授权上限，请缩小范围。")
    const digest = createHash("sha256")
    const projected = rows.map(item => {
        const row = item as Record<string, unknown>
        if (!Object.hasOwn(row, plan.key) || row[plan.key] == null) unavailableWrite()
        if (plan.scope) {
            const actual = row[plan.scope.field]
            const expected = plan.scope.value
            const sameInteger = typeof actual === "bigint" && typeof expected === "number" &&
                Number.isSafeInteger(expected) && actual === BigInt(expected)
            if (actual !== expected && !sameInteger) unavailableWrite()
        }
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
