// One vocabulary for query bindings, chart settings, navigation and SQL.
// Intraday steps partition a local day; calendar units advance by civil boundaries.
export const clockSteps = {
    second: 1, "5s": 5, "10s": 10, "15s": 15, "30s": 30,
    minute: 60, "5m": 300, "15m": 900, "30m": 1800,
    hour: 3600, "3h": 10800, "6h": 21600, "12h": 43200,
} as const

export type ClockUnit = keyof typeof clockSteps
export const grainLabels = {
    second: "秒", "5s": "5 秒", "10s": "10 秒", "15s": "15 秒", "30s": "30 秒",
    minute: "分钟", "5m": "5 分钟", "15m": "15 分钟", "30m": "30 分钟",
    hour: "小时", "3h": "3 小时", "6h": "6 小时", "12h": "12 小时",
    day: "日", week: "周", month: "月", quarter: "季度", year: "年",
}
export type ChartTimeUnit = keyof typeof grainLabels
export const chartTimeUnits = Object.keys(grainLabels) as ChartTimeUnit[]
export const clockUnits = Object.keys(clockSteps) as ClockUnit[]
export const finer: Partial<Record<ChartTimeUnit, ChartTimeUnit>> = {
    year: "quarter", quarter: "month", month: "day", week: "day", day: "hour",
    "12h": "hour", "6h": "hour", "3h": "hour", hour: "minute",
    "30m": "minute", "15m": "minute", "5m": "minute", minute: "second",
    "30s": "second", "15s": "second", "10s": "second", "5s": "second",
}

export function isClockUnit(unit?: ChartTimeUnit): unit is ClockUnit {
    return !!unit && Object.hasOwn(clockSteps, unit)
}

export function grainSeconds(unit: ChartTimeUnit) {
    return isClockUnit(unit) ? clockSteps[unit] : 0
}

type ClockClip = { key: string; unit: ClockUnit }
export function isClockClip(clip?: ClockClip | { from: string; to: string }): clip is ClockClip {
    return !!clip && "key" in clip
}

// Quantize layout changes. A one-pixel resize should not re-query a chart.
export function pointBudget(width: number) {
    return Math.max(24, Math.min(60, Math.round(width / 144) * 6))
}

export const MAX_TIME_BUCKETS = 500
const day = 86400
// Means are used only for ranking, never to construct calendar boundaries.
const calendarSeconds = { day, week: 7 * day, month: 365.2425 * day / 12, quarter: 365.2425 * day / 4, year: 365.2425 * day }

export function adaptiveUnit(spanMs: number, targetPoints = 30, limit = MAX_TIME_BUCKETS, dateOnly = false) {
    const budget = Math.min(limit, MAX_TIME_BUCKETS)
    const target = Math.min(targetPoints, budget)
    let best: ChartTimeUnit = "year"
    let score = Infinity
    for (const unit of chartTimeUnits) {
        if (dateOnly && isClockUnit(unit)) continue
        const seconds = isClockUnit(unit) ? clockSteps[unit] : calendarSeconds[unit]
        const points = spanMs / (1000 * seconds)
        if (points > budget) continue
        // Ratios keep short and long windows on the same scale. Prefer natural
        // boundaries when two nearby candidates have comparable density.
        const distance = Math.abs(Math.log(Math.max(points, 1) / target)) + (/^\d/.test(unit) ? 0.15 : 0)
        if (distance < score) {
            score = distance
            best = unit
        }
    }
    return best
}
