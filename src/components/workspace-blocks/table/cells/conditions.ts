import type { TableFormatCondition, TableFormatOptions, TableTone } from "@shared/schemas/workspace-blocks/table-format"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { compareNumbers, parseTimestamp } from "../../shared/scalar.js"

export const toneClasses: Record<TableTone, string> = {
    gray: "bg-muted text-muted-foreground",
    blue: "bg-blue-100 text-blue-900 dark:bg-blue-900 dark:text-blue-100",
    green: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100",
    red: "bg-red-100 text-red-900 dark:bg-red-900 dark:text-red-100",
    orange: "bg-orange-100 text-orange-900 dark:bg-orange-900 dark:text-orange-100",
    gold: "bg-yellow-100 text-yellow-900 dark:bg-yellow-900 dark:text-yellow-100",
    purple: "bg-purple-100 text-purple-900 dark:bg-purple-900 dark:text-purple-100",
}

// Opaque backgrounds keep pinned cells readable while the other columns scroll behind them.
const rowClasses: Record<TableTone, string> = {
    gray: "[&>td]:bg-muted",
    blue: "[&>td]:bg-blue-50 dark:[&>td]:bg-blue-950",
    green: "[&>td]:bg-emerald-50 dark:[&>td]:bg-emerald-950",
    red: "[&>td]:bg-red-50 dark:[&>td]:bg-red-950",
    orange: "[&>td]:bg-orange-50 dark:[&>td]:bg-orange-950",
    gold: "[&>td]:bg-yellow-50 dark:[&>td]:bg-yellow-950",
    purple: "[&>td]:bg-purple-50 dark:[&>td]:bg-purple-950",
}

function fieldValue(row: WorkspaceQueryRow | undefined, key: string) {
    return row && Object.hasOwn(row, key) ? row[key] : undefined
}

function compare(left: unknown, right: unknown) {
    const order = compareNumbers(left, right)
    if (order !== undefined) return order
    const a = parseTimestamp(left)
    const b = parseTimestamp(right)
    if (a && b) return a.date.getTime() - b.date.getTime()
}

function matchesScalar(operator: TableFormatCondition["operator"], actual: unknown, expected: unknown) {
    if (expected == null || typeof expected === "object") return false
    if (operator === "eq" || operator === "ne") return (String(actual) === String(expected)) === (operator === "eq")
    if (operator === "contains" || operator === "notContains") return String(actual).includes(String(expected)) === (operator === "contains")
    const order = compare(actual, expected)
    if (order === undefined) return false
    switch (operator) {
        case "gt": return order > 0
        case "gte": return order >= 0
        case "lt": return order < 0
        case "lte": return order <= 0
    }
}

function matches(condition: TableFormatCondition, value: unknown, row: WorkspaceQueryRow | undefined, now: number) {
    const { field, operator, values, compareField } = condition
    const actual = field ? fieldValue(row, field) : value
    if (actual === undefined) return false
    if (operator === "isEmpty") return actual === null || actual === ""
    if (operator === "notEmpty") return actual !== null && actual !== ""
    if (actual === null || typeof actual === "object") return false

    const expected = compareField ? fieldValue(row, compareField) : condition.value
    if (operator === "expired" || operator === "withinDays") {
        const instant = parseTimestamp(actual)
        if (!instant) return false
        const difference = instant.date.getTime() - now
        return operator === "expired" ? difference < 0 : difference >= 0 && difference <= Number(expected) * 86400000
    }
    if (operator === "in" || operator === "notIn") {
        return values?.some((entry) => String(entry) === String(actual)) === (operator === "in")
    }
    if (operator === "between") {
        const low = compare(actual, values?.[0])
        const high = compare(actual, values?.[1])
        return low !== undefined && high !== undefined && low >= 0 && high <= 0
    }
    return matchesScalar(operator, actual, expected)
}

export function matchingRule(value: unknown, options: TableFormatOptions, row?: WorkspaceQueryRow, now = Date.now()) {
    return options.rules?.find(({ when, join }) => {
        const match = (condition: TableFormatCondition) => matches(condition, value, row, now)
        return join === "or" ? when.some(match) : when.every(match)
    })
}

export function rowHighlightRule(
    row: WorkspaceQueryRow,
    columns: readonly (TableFormatOptions & { field: string })[] = [],
    now = Date.now(),
) {
    for (const column of columns) {
        if (!column.rules?.some((rule) => rule.scope === "row") || !Object.hasOwn(row, column.field)) continue
        const rule = matchingRule(fieldValue(row, column.field), column, row, now)
        if (rule?.scope === "row") return rule
    }
}

export function rowHighlightClass(...args: Parameters<typeof rowHighlightRule>) {
    const rule = rowHighlightRule(...args)
    return rule ? rowClasses[rule.color] + (rule.bold ? " [&>td]:font-semibold" : "") : ""
}
