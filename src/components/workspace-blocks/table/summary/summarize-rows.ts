import type { TableSummary } from "@shared/schemas/table-query"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { compareNumbers, decimal } from "../cells/scalar.js"
import { quotient } from "../computed/derived-values.js"

export type SummaryValue = string | number | boolean | null
export type Subtotal = { group?: SummaryValue; value: SummaryValue }
export type SummaryResult = { error: string } | { rows: Subtotal[] }

function read(row: WorkspaceQueryRow, field: string) {
    if (!Object.hasOwn(row, field)) return
    const value = row[field]
    if (value === null) return null
    if (typeof value === "object") return
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) return
    if (typeof value === "string" && /^\[二进制 · \d+ 字节\]$/.test(value)) return
    return value
}

// Use the column's final display units to round an average only once, including cents and percentages.
function averagePlaces(column?: WorkspaceTableColumn) {
    if (!column) return 12
    const { format, precision, currency, scale } = column
    const places = precision ?? (format === "currency" ? (currency === "JPY" ? 0 : 2) : undefined)
    if (places === undefined) return 12
    if (format === "percent") return places + (scale === "percent" ? 0 : 2)
    if (format === "currency" || format === "number") return places - (scale === "cents" ? 2 : scale === "wan" ? 4 : 0)
    return places
}

function sumOrAverage(values: (string | number)[], average: boolean, column?: WorkspaceTableColumn) {
    let places = 0
    let total = 0n
    for (const value of values) {
        const parsed = decimal(value)
        if (!parsed) return
        if (parsed.scale > places) {
            total *= 10n ** BigInt(parsed.scale - places)
            places = parsed.scale
        }
        total += parsed.units * 10n ** BigInt(places - parsed.scale)
    }
    const target = average ? averagePlaces(column) : places
    const shift = Math.max(-target, 0)
    const divisor = 10n ** BigInt(places + shift) * BigInt(average ? values.length : 1)
    const result = quotient(total, divisor, Math.max(target, 0))
    if (result === null) return
    const text = shift && result !== "0" ? result + "0".repeat(shift) : result
    return text.length <= 160 ? text : undefined
}

function summarizeGroup(rows: readonly WorkspaceQueryRow[], { fn, field }: TableSummary, column?: WorkspaceTableColumn) {
    if (fn === "count") return rows.length
    if (!field) return
    const values: (string | number | boolean)[] = []
    for (const row of rows) {
        const value = read(row, field)
        if (value === undefined) return
        if (value !== null) values.push(value)
    }
    if (fn === "distinct") return new Set(values).size
    if (!values.length) return null
    const scalars = values.filter((value) => typeof value !== "boolean")
    if (scalars.length !== values.length) return
    if (fn === "avg" || fn === "sum") return sumOrAverage(scalars, fn === "avg", column)
    const numeric = scalars.every((value) => decimal(value) !== undefined)
    if (!numeric && scalars.some((value) => typeof value !== "string")) return
    return scalars.reduce((previous, item) => {
        const order = numeric ? compareNumbers(item, previous)! : String(item).localeCompare(String(previous), "zh-CN")
        return (fn === "min" ? order < 0 : order > 0) ? item : previous
    })
}

export function summarizeRows(rows: readonly WorkspaceQueryRow[], spec: TableSummary, column?: WorkspaceTableColumn): SummaryResult {
    const groups = new Map<SummaryValue | undefined, WorkspaceQueryRow[]>()
    if (!spec.groupBy) groups.set(undefined, [])
    for (const row of rows) {
        const group = spec.groupBy ? read(row, spec.groupBy) : undefined
        if (spec.groupBy && group === undefined) return { error: "此列含有无法分组的值，请更换分组字段。" }
        const members = groups.get(group) ?? []
        members.push(row)
        groups.set(group, members)
    }
    const totals: Subtotal[] = []
    for (const [group, members] of groups) {
        const value = summarizeGroup(members, spec, column)
        if (value === undefined) return { error: "此列存在不支持的值或超过可计算精度，请更换字段或汇总方式。" }
        totals.push({ group, value })
    }
    return { rows: totals }
}
