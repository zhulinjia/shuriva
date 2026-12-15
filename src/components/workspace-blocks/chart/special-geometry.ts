export function extent(values: number[]) {
    const min = Math.min(...values)
    const max = Math.max(...values)
    const ticks = min === max ? [min] : [min, min / 2 + max / 2, max]
    function position(value: number) {
        if (min === max) return 0.5
        // A finite pair of coordinates can have a span outside the floating-point range.
        return Number.isFinite(max - min) ? (value - min) / (max - min) : (value / 2 - min / 2) / (max / 2 - min / 2)
    }
    return { min, max, ticks, position }
}

export function portions(values: (number | null | undefined)[], partial: boolean) {
    if (partial) return { message: "数据范围不完整，无法计算占比。" }
    if (values.some((value) => value != null && (!Number.isFinite(value) || value < 0))) {
        return { message: "计算占比需要非负数值，请检查指标。" }
    }
    const max = Math.max(0, ...values.map((value) => value ?? 0))
    if (!max) return { message: "没有大于零的数值，无法计算占比。" }
    const weights = values.map((value) => (value ?? 0) / max)
    const sum = weights.reduce((total, weight) => total + weight, 0)
    let offset = 0
    return {
        missing: values.filter((value) => value == null).length,
        slices: weights.map((weight, index) => {
            const start = offset / sum
            offset += weight
            return { start, end: offset / sum, fraction: values[index] == null ? null : weight / sum }
        }),
    }
}

// Two arcs also cover a single slice filling the whole circle.
export function sector(start: number, end: number, donut: boolean) {
    if (end <= start) return ""
    const mid = (start + end) / 2
    const point = (fraction: number, radius: number) => {
        const angle = fraction * Math.PI * 2
        return `${50 + Math.sin(angle) * radius},${50 - Math.cos(angle) * radius}`
    }
    const outer = `M${point(start, 48)} A48,48 0 0 1 ${point(mid, 48)} A48,48 0 0 1 ${point(end, 48)}`
    const inner = `L${point(end, 30)} A30,30 0 0 0 ${point(mid, 30)} A30,30 0 0 0 ${point(start, 30)}`
    return outer + (donut ? inner : "L50,50") + "Z"
}

export function navigatePoint(key: string, index: number, total: number, columns = 1) {
    switch (key) {
        case "ArrowRight": return Math.min(total - 1, index + 1)
        case "ArrowLeft": return Math.max(0, index - 1)
        case "ArrowUp": return index >= columns ? index - columns : index
        case "ArrowDown": return index + columns < total ? index + columns : index
        case "Home": return 0
        case "End": return total - 1
    }
}
