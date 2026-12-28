import type { WorkspaceControl, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { TableFilterRule } from "../../shared/schemas/table-query.js"
import { normalizeFieldType } from "../../shared/field-types.js"
import { controlField, supportsExactIntegerText } from "./field-capabilities.js"
import type { DatasourceColumn, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { ServiceError } from "../errors.js"

type Filter = WorkspaceQuery["filters"][number]
type Scalar = Exclude<Filter["value"], null>
type Numeric = { digits: bigint; exponent: number }
type ComparisonField = NonNullable<ReturnType<typeof controlField>>

export function validateFixedFilters(filters: Filter[], table: DatasourceTable, engine: DatasourceEngine, countFilters?: Filter[]): void {
    if (!filters.length) return
    const columns = new Map(table.columns.map((column) => [column.name, column]))
    for (const filter of filters) {
        const { field, operator, value } = filter
        const reason = countFilters?.includes(filter) ? "workspace_invalid_count_filter" : "workspace_invalid_filter_operand"
        if (value === null) continue // Operand validation already restricts this to IS [NOT] NULL.
        const column = columns.get(field)
        const type = column && controlField(column.type, engine)
        if (!column || !type) throw new ServiceError("invalid_input", "此字段类型的固定筛选暂时只支持判断空值。", reason)
        if (operator === "contains" && type.kind !== "text") throw new ServiceError("invalid_input", "包含条件需要文本字段。", reason)
        try {
            comparisonValue(value, column, type, engine, operator)
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error
            throw new ServiceError("invalid_input", `固定条件的值与字段类型不符。${error.message}`, reason)
        }
    }
}

export function invalidParams(message: string): never {
    throw new ServiceError("invalid_input", message, "workspace_invalid_params")
}

function parseNumeric(text: string): Numeric {
    const match = text.match(/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,3}))?$/)
    const whole = match?.[2] ?? ""
    const fraction = match?.[3] ?? ""
    const exponent = Number(match?.[4] ?? 0)
    if (!match || text.length > 128 || whole.length + fraction.length === 0 || Math.abs(exponent) > 308) {
        invalidParams("请填写有效的数值。")
    }
    return { digits: BigInt(`${match[1] === "-" ? "-" : ""}${whole}${fraction}`), exponent: exponent - fraction.length }
}

export function compareNumeric(left: Scalar, right: Scalar): boolean {
    const from = parseNumeric(String(left))
    const to = parseNumeric(String(right))
    const common = Math.min(from.exponent, to.exponent)
    return from.digits * 10n ** BigInt(from.exponent - common) > to.digits * 10n ** BigInt(to.exponent - common)
}

function parseInteger(value: unknown, allowLong: boolean, range: "signed" | "unsigned" | "unknown") {
    const text = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isSafeInteger(value) ? String(value) : ""
    if (!/^[+-]?\d{1,20}$/.test(text)) invalidParams("请填写有效的整数。长整数须使用精确的数字文本。")
    const exact = BigInt(text)
    if (exact < (range === "unsigned" ? 0n : -(2n ** 63n)) || exact >= (range === "signed" ? 2n ** 63n : 2n ** 64n)) {
        invalidParams("整数超出了可查询的范围。")
    }
    const numeric = Number(exact)
    if (Number.isSafeInteger(numeric)) return numeric
    if (!allowLong) invalidParams("该字段不支持超出安全整数范围的值。")
    return exact.toString()
}

// A control can target multiple columns. Check the actual signedness again when binding each predicate.
export function parseControlValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine) {
    if (type === "integer" && engine === "mysql") return parseInteger(value, true, "unknown")
    return parseFilterValue(value, type, engine)
}

export function parseFilterValue(value: unknown, type: "integer" | "text", engine: DatasourceEngine): string | number
export function parseFilterValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine): Scalar
export function parseFilterValue(value: unknown, type: WorkspaceControl["valueType"], engine: DatasourceEngine): Scalar {
    if (type === "text") {
        if (typeof value !== "string" || value.length === 0) invalidParams("请填写有效的文本。")
        return value
    }
    if (type === "boolean") {
        if (typeof value !== "boolean") invalidParams("请选择是或否。")
        return value
    }
    if (type === "date") {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-")) {
            invalidParams("日期需要使用 YYYY-MM-DD 格式。")
        }
        const date = new Date(value)
        if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) invalidParams("请选择有效的日期。")
        return value
    }
    if (type === "integer") return parseInteger(value, supportsExactIntegerText(engine), "signed")
    if (typeof value !== "number" && typeof value !== "string") invalidParams("请填写有效的数值。")
    const text = typeof value === "string" ? value.trim() : String(value)
    const { digits } = parseNumeric(text)
    if (typeof value === "number" && (Math.abs(value) > Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(Number(digits)))) {
        invalidParams("高精度数值须使用精确的数字文本。")
    }
    return text
}

// Expand exponents as digits. A MySQL floating-point conversion or an implicit scale of zero would round the bound.
function mysqlDecimal(text: string) {
    let { digits, exponent } = parseNumeric(text)
    if (!digits) return { value: "0", mysqlScale: 0 }
    while (exponent < 0 && digits % 10n === 0n) {
        digits /= 10n
        exponent++
    }
    const mysqlScale = Math.max(0, -exponent)
    const absolute = (digits < 0n ? -digits : digits).toString() + "0".repeat(Math.max(0, exponent))
    if (mysqlScale > 30 || absolute.length > 65) invalidParams("该数值超出了 MySQL 的精确小数范围。")
    const padded = absolute.padStart(mysqlScale + 1, "0")
    const plain = mysqlScale ? padded.slice(0, -mysqlScale) + "." + padded.slice(-mysqlScale) : padded
    return { value: digits < 0n ? "-" + plain : plain, mysqlScale }
}

export function comparisonValue(value: Scalar, column: DatasourceColumn, field: ComparisonField, engine: DatasourceEngine,
    operator: TableFilterRule["operator"]): { value: Scalar; mysqlScale?: number } {
    if (field.kind === "uuid" || field.kind === "enum") {
        if (operator !== "eq") invalidParams("此字段仅支持等值比较。")
        if (field.kind === "uuid" && (typeof value !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value))) {
            invalidParams("请填写有效的 UUID。")
        }
        if (field.kind === "enum" && (typeof value !== "string" || (column.enumValues && !column.enumValues.includes(value)))) {
            invalidParams("请填写有效的枚举值。")
        }
    }
    if (field.kind === "text" && value === "") return { value }
    if (engine === "mysql" && field.kind === "integer") {
        const long = ["bigint", "int8"].includes(normalizeFieldType(column.type))
        const parsed = parseInteger(value, long, column.unsigned ? "unsigned" : "signed")
        return typeof parsed === "string" ? { value: parsed, mysqlScale: 0 } : { value: parsed }
    }
    const parsed = parseFilterValue(value, field.valueType, engine)
    if (engine === "mysql" && field.kind === "number" && ["decimal", "numeric", "dec"].includes(normalizeFieldType(column.type))) {
        return mysqlDecimal(String(parsed))
    }
    return { value: parsed }
}
