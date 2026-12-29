import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { BlockConfig, BlockResult } from "../shared/types.js"
import { displayText } from "../../../../shared/transform-result.js"
import { displayValue } from "../shared/display-value.js"
import { transformColumn, transformText } from "../shared/transform-display.js"

// Drivers may return decimals as strings. Keep the original precision for the tooltip.
export function numericValue(value: unknown) {
    if (value === null) return null
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
    }
}

export function chartProjection(component: BlockConfig<"chart">, rows: WorkspaceQueryRow[], transforms?: BlockResult["transforms"]) {
    const { xField, yField } = component
    const x = transformColumn(component, xField, transforms, rows.length)
    const y = transformColumn(component, yField, transforms, rows.length)
    const unavailable = [x, y].find((item) => item && item.state !== "ready")
    if (unavailable) return { series: [], message: transformText(unavailable, 0) }
    const series = rows.map((row, index) => {
        const label = x ? transformText(x, index) : displayValue(row[xField])
        const original = y ? transformText(y, index) : displayValue(row[yField])
        const value = numericValue(row[yField])
        return { label, value, original }
    })
    return { series }
}

export function derivedLabel(chart: BlockConfig<"chart">, transforms: BlockResult["transforms"], field: string, raw: string) {
    const binding = chart.transforms?.find(item => item.target === field)
    if (!binding) return raw
    if (binding.scope !== "value") return "衍生值不可用"
    const display = transforms?.get(field)
    return displayText(display?.state === "ready" ? display.derived?.get(raw) : undefined)
}

// Keep the same horizontal slot for every category, including gaps and repeated labels.
export function denseBarPath(
    series: readonly { value?: number | null }[],
    area: { x: number; y: number; width: number; height: number },
    scale: (value: number) => number | undefined,
) {
    const zero = scale(0)
    if (!series.length || zero == null || !Number.isFinite(zero)) return ""
    const baseline = Math.min(area.y + area.height, Math.max(area.y, zero))
    const band = area.width / series.length
    const width = Math.min(56, band * 0.8)
    let path = ""
    for (const [index, { value }] of series.entries()) {
        if (value == null || value === 0) continue
        const y = scale(value)
        if (y == null || !Number.isFinite(y)) continue
        const x = area.x + band * (index + 0.5) - width / 2
        path += `M${x},${baseline}V${y}h${width}V${baseline}Z`
    }
    return path
}
