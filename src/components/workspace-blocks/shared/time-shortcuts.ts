import type { TimeRange } from "@shared/schemas/time-range"

// Shortcuts are presentation choices. Queries carry the complete rule.
export const shortcuts = {
    today: { type: "calendar", unit: "day" },
    yesterday: { type: "calendar", unit: "day", offset: -1 },
    week: { type: "calendar", unit: "week", throughToday: true },
    month: { type: "calendar", unit: "month", throughToday: true },
    quarter: { type: "calendar", unit: "quarter", throughToday: true },
    year: { type: "calendar", unit: "year", throughToday: true },
} satisfies Record<string, TimeRange>

export function recentDays(count: number): TimeRange {
    return { type: "rolling", unit: "day", count }
}

export type EditableRange = Exclude<TimeRange, { type: "calendar" }>

export function selectRange(range: TimeRange | undefined, kind: EditableRange["type"]): EditableRange {
    if (range && range.type === kind) return range
    return kind === "fixed" ? { type: "fixed", from: "", to: "" } : { type: "rolling", unit: "hour", count: 24 }
}
