import type { ChartSeries, ChartTime } from "../../../../shared/schemas/workspace-blocks/chart.js"
import type { WorkspaceQueryRow } from "../../../../shared/schemas/workspace-results.js"
import { formattedValue } from "../shared/scalar.js"
import type { BlockConfig, BlockResult } from "../shared/types.js"
import { chartProjection, numericValue } from "./chart-projection.js"
import { projectTimeline } from "./timeline.js"
import type { CalendarWindow } from "./calendar.js"

export type Chart = BlockConfig<"chart">
export type Metric = ChartSeries & { name: string; index: number; color: string }
export type Slot = {
    label: string
    values: (number | null | undefined)[]
    originals: string[]
    indices: (number | undefined)[]
    key?: string
    x?: number
    raw?: number | string | null
    notes?: string[]
    baseline?: { period: string; label: string; value: string; change: string }
}
export type Plot = {
    metrics: Metric[]
    slots: Slot[]
    warning: string
    missing: number
    message?: string
}
const extraColors = ["#0284c7", "#a16207", "#db2777", "#65a30d", "#475569", "#9333ea", "#dc2626"]
export function colorAt(index: number) {
    return index < 5 ? `var(--chart-${index+1})` : extraColors[(index-5) % extraColors.length]!
}

function definitions(component: Chart, groups: string[]) {
    const { yField: field, valueFormat: format } = component
    const list: ChartSeries[] = groups.length ? groups.map((label) => ({ field, format, label }))
        : [{ field, format }, ...(component.series ?? [])]
    return list.map((item, index) => ({
        ...item, index, color: colorAt(index),
        name: item.label ?? component.fieldLabels?.find((f) => f.field === item.field)?.label ?? item.field,
    }))
}

export function projectSeries(component: Chart, rows: WorkspaceQueryRow[], transforms?: BlockResult["transforms"],
    time?: ChartTime, window?: CalendarWindow, partial = false): Plot {
    const empty = { metrics: [], slots: [], missing: 0, warning: "" }
    const { splitBy, xField } = component
    const primary = chartProjection(component, rows, transforms)
    if (primary.message) return { ...empty, message: primary.message }
    const groups = new Map<unknown, number>()
    const categories = new Map<unknown, number>()
    const indices: number[][] = []
    const first: number[] = []
    for (const [index, row] of rows.entries()) {
        if (!splitBy) {
            first.push(index)
            continue
        }
        const group = row[splitBy]
        if (!groups.has(group)) groups.set(group, groups.size)
        const x = row[xField]
        if (!categories.has(x)) {
            categories.set(x, first.length)
            first.push(index)
            indices.push([])
        }
        const slot = indices[categories.get(x)!]!
        const column = groups.get(group)!
        if (slot[column] !== undefined) return { ...empty, message: "同一横轴和系列有多条记录，请检查分组维度。" }
        slot[column] = index
    }
    if (groups.size > 12) return { ...empty, message: "拆分后超过 12 个系列，请先筛选分组范围。" }
    const metrics = definitions(component, [...groups.keys()].map((value) => value == null ? "（空值）" : String(value) || "（空文本）"))
    const columns = [primary.series, ...(component.series ?? []).map(({ field, format }) =>
        chartProjection({ ...component, yField: field, valueFormat: format }, rows, transforms).series)]
    const timeline = projectTimeline(first.map((i, position) => ({ ...primary.series[i]!, position })),
        first.map((i) => rows[i]!), component, time, window, partial)
    const slots = timeline.series.map(({ label, position, key }) => {
        const slot: Slot = { label, values: [], originals: [], indices: [], key }
        if (component.chartType === "scatter" && position != null && !component.transforms?.some((t) => t.target === xField)) {
            slot.x = numericValue(rows[first[position]!]![xField]) ?? undefined
        }
        for (const m of metrics) {
            const i = position == null ? undefined : splitBy ? indices[position]![m.index] : first[position]
            const point = i == null ? undefined : columns[splitBy ? 0 : m.index]![i]
            const zero = time?.fill === "zero" && !!window && !partial
            if (component.analysis && !component.transforms?.length && m.index === 0) {
                const value = i == null ? zero ? 0 : null : rows[i]![component.yField]
                if (typeof value === "number" || typeof value === "string" || value === null) slot.raw = value
            }
            slot.indices.push(i)
            slot.values.push(point ? point.value : zero ? 0 : null)
            slot.originals.push(point ? point.original : zero ? formattedValue(0, m.format) + "（补零）" : partial ? "未返回" : "无记录")
        }
        return slot
    })
    return { metrics, slots, missing: timeline.missing, warning: timeline.warning }
}
