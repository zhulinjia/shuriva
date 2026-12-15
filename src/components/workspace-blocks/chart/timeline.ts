import type { WorkspaceQueryRow } from "../../../../shared/schemas/workspace-results.js"
import type { ChartTime } from "../../../../shared/schemas/workspace-blocks/chart.js"
import type { BlockConfig } from "../shared/types.js"
import { formattedValue } from "../shared/scalar.js"
import { bucket, calendarSlots, periodLabel, type CalendarWindow } from "./calendar.js"
import type { chartProjection } from "./chart-projection.js"

type Point = ReturnType<typeof chartProjection>["series"][number] & { position?: number; key?: string }

export function projectTimeline(points: Point[], rows: WorkspaceQueryRow[], component: BlockConfig<"chart">,
    time: ChartTime | undefined, window: CalendarWindow | undefined, partial: boolean) {
    const base = { series: points, missing: 0, warning: "" }
    if (!window || !points.length || component.transforms?.some((t) => t.target === component.xField)) return base
    const keys = rows.map((row) => bucket(String(row[component.xField]), window.unit))
    const slots = calendarSlots(keys, window, partial)
    if (!slots) return { ...base, warning: "无法补齐完整时间轴，当前仅展示已返回的时段。" }
    if (new Set(keys).size !== keys.length) return { ...base, warning: "同一时段有多条数据，请按维度拆分系列。" }
    const byKey = new Map(keys.map((key, i) => [key, points[i]]))
    const series: Point[] = slots.map((key) => {
        const point = byKey.get(key)
        const label = periodLabel(key, window.unit)
        if (point) return { ...point, key, label: window.unit === "day" ? point.label : label }
        return !partial && time?.fill === "zero" ? { label, key, value: 0, original: formattedValue(0, component.valueFormat) + "（补零）" }
            : { label, key, value: null, original: partial ? "未返回" : "无记录" }
    })
    return { series, missing: series.length - keys.length, warning: "" }
}
