import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceCellValue, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { ComputedColumn } from "@shared/schemas/workspace-blocks/computed"
import { compareNumbers, decimal, parseTimestamp } from "../cells/scalar.js"

type Arithmetic = Extract<ComputedColumn, { precision?: number }>
type Status = Extract<ComputedColumn, { operation: "status" }>
const power = (scale: number) => 10n ** BigInt(scale)
const dayMs = 86400000
const divisionPrecision = 8
const percentPrecision = 2

// Divide once and round the absolute result half up. Keep it a decimal string even for integer columns.
export function quotient(top: bigint, bottom: bigint, places: number) {
    if (bottom === 0n) return null
    const numerator = (top < 0n ? -top : top) * power(places)
    const denominator = bottom < 0n ? -bottom : bottom
    const rounded = (numerator + denominator / 2n) / denominator
    const text = rounded.toString().padStart(places + 1, "0")
    const split = text.length - places
    const fraction = text.slice(split).replace(/0+$/, "")
    const sign = rounded !== 0n && (top < 0n) !== (bottom < 0n) ? "-" : ""
    const result = sign + text.slice(0, split) + (fraction ? "." + fraction : "")
    // Same precision bound as the table's decimal cell formatter.
    return result.length <= 160 ? result : null
}

function numberValue(value: unknown) {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) return
    return decimal(value)
}

function arithmetic(column: Arithmetic, left: unknown, right: unknown) {
    const a = numberValue(left)
    const b = numberValue(right)
    if (!a || !b) return null
    const scale = Math.max(a.scale, b.scale, 0)
    const x = a.units * power(scale - a.scale)
    const y = b.units * power(scale - b.scale)
    const { operation, precision } = column
    switch (operation) {
        case "add": return quotient(x + y, power(scale), precision ?? scale)
        case "subtract": return quotient(x - y, power(scale), precision ?? scale)
        case "multiply": return quotient(x * y, power(scale * 2), precision ?? scale * 2)
        case "divide": return quotient(x, y, precision ?? divisionPrecision)
        // Store the ratio. The percent cell scales it by 100 for presentation.
        case "percent": return quotient(x, y, (precision ?? percentPrecision) + 2)
    }
}

function status(column: Status, value: WorkspaceCellValue | undefined, now: number) {
    const input = column.value
    if (value === undefined || (value !== null && typeof value === "object")) return null
    if (column.operator === "isEmpty") return value === null || value === "" ? column.yes : column.no
    if (value === null) return null
    if (column.operator === "expired") {
        const date = parseTimestamp(value)
        return date ? (date.date.getTime() < now ? column.yes : column.no) : null
    }
    if (column.operator === "eq" || column.operator === "ne") {
        return (String(value) === String(input)) === (column.operator === "eq") ? column.yes : column.no
    }
    const comparison = compareNumbers(value, input)
    if (comparison === undefined) return null
    const matches = column.operator === "gt" ? comparison > 0 : column.operator === "gte" ? comparison >= 0
        : column.operator === "lt" ? comparison < 0 : comparison <= 0
    return matches ? column.yes : column.no
}

function calculate(row: WorkspaceQueryRow, column: ComputedColumn, now: number) {
    const read = (field: string) => Object.hasOwn(row, field) ? row[field] : undefined
    switch (column.operation) {
        case "concat": {
            const values = column.fields.map(read)
            if (values.some((value) => value == null || typeof value === "object" || String(value).length > 4000)) return null
            const result = values.join(column.separator ?? "")
            return result.length > 4000 ? null : result
        }
        case "dateDiff": {
            const left = parseTimestamp(read(column.left))
            const right = parseTimestamp(read(column.right))
            return left && right ? Math.trunc((left.date.getTime() - right.date.getTime()) / dayMs) : null
        }
        case "remainingDays":
        case "elapsedDays": {
            const date = parseTimestamp(read(column.source))
            if (!date) return null
            const elapsed = (now - date.date.getTime()) / dayMs
            return column.operation === "remainingDays" ? Math.ceil(-elapsed) || 0 : Math.floor(elapsed)
        }
        case "status": return status(column, read(column.source), now)
        default: return arithmetic(column, read(column.left), read(column.right))
    }
}

export function derivedRows(rows: WorkspaceQueryRow[], computed?: readonly ComputedColumn[], now = Date.now()): WorkspaceQueryRow[] {
    if (!computed?.length) return rows
    return rows.map((row) => {
        // Read only the original row. Even a field named "__proto__" is treated as an ordinary data property.
        const values = computed.filter(({ field }) => !Object.hasOwn(row, field)).map((column) => [column.field, calculate(row, column, now)])
        return { ...row, ...Object.fromEntries(values) }
    })
}

export function derivedColumns(computed: readonly ComputedColumn[] = []): WorkspaceTableColumn[] {
    return computed.map((column) => {
        const { field, label, operation } = column
        const hint = "计算列 · 仅用于展示，不能用于查询、筛选或排序"
        if (operation === "concat") return { field, label, hint, format: "plain" }
        if (operation === "status") return { field, label, hint, format: "badge" }
        const precision = "precision" in column ? column.precision : undefined
        return {
            field, label, hint, align: "right",
            format: operation === "percent" ? "percent" : "number",
            precision: operation === "percent" ? precision ?? percentPrecision : precision,
        }
    })
}
