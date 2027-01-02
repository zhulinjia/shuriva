import { chartTimeUnits, clockUnits, MAX_TIME_BUCKETS } from "../time-grain.js"
import { z } from "zod"
import { identifier } from "./table-query.js"

export { MAX_TIME_BUCKETS }
const day = z.iso.date().refine(value => !value.startsWith("0000-"))
export { day as calendarDaySchema }
const calendarUnits = ["day", "week", "month", "quarter", "year"] as const
export const rollingLimits = { second: 3_155_760_000, minute: 52_596_000, hour: 876_600, day: 36_525, week: 5_218, month: 1200, quarter: 400, year: 100 }

export const dateClipSchema = z.strictObject({ from: day, to: day })
    .refine(value => value.from <= value.to && value.to !== "9999-12-31", "请填写有效的起止日期，结束日须有可表示的次日。")

const fixed = dateClipSchema.safeExtend({ type: z.literal("fixed") })
    .describe("明确的固定日期，from 和 to 均含当天。指定月份但省略年份时依据当前日期和上下文确定年份。")

const rolling = z.strictObject({
    type: z.literal("rolling"),
    unit: z.enum(["second", "minute", "hour", ...calendarUnits]),
    count: z.int().positive().max(rollingLimits.second),
}).refine(value => value.count <= rollingLimits[value.unit], { path: ["count"], message: "滚动时间范围不能超过一百年。" })
    .describe("最近 N 个单位。秒、分钟和小时从当前时刻回推，天及更大单位按自然日计算并包含今天。")

const monthDay = z.int().min(1).max(31)
const calendar = z.strictObject({
    type: z.literal("calendar"),
    unit: z.enum(calendarUnits),
    offset: z.int().min(-1200).max(1200).optional().describe("相对当前周期的整数偏移，省略为 0，上一个周期为 -1。"),
    startDay: monthDay.optional(),
    endDay: monthDay.optional(),
    throughToday: z.literal(true).optional().describe("截止到该周期对应今天的自然日末。"),
    toDate: z.literal(true).optional().describe("从周期起点到该周期对应的当前时刻。"),
}).refine(value => {
    const partial = value.startDay !== undefined || value.endDay !== undefined
    if (partial) return value.unit === "month" && !value.toDate && !value.throughToday && (value.startDay ?? 1) <= (value.endDay ?? 31)
    return !(value.toDate && value.throughToday)
}, "月内日号须有序且只能用于月，不能同时指定多个截止方式。")
    .describe("按自然周期，周一为周首。仅给出日号时按当月，月内范围用 startDay 和 endDay，包含两端，短月止于月末。")

export const TIME_ZONE_HEADER = "x-shuriva-time-zone"
export const timeRangeSchema = z.discriminatedUnion("type", [fixed, rolling, calendar])
export type TimeRange = z.infer<typeof timeRangeSchema>

export const periodSchema = z.strictObject({
    field: identifier.describe("用于筛选的源表日期或时间字段。纯日期按当天 00:00:00 比较。"),
    range: timeRangeSchema,
}).describe("在聚合或分页之前按源表字段筛选，日期按服务端自然日计算。")
export type Period = z.infer<typeof periodSchema>

// Exact instants are execution metadata, never part of an AI proposal or a saved chart.
export const anchorSchema = z.int().min(Date.UTC(1300, 0, 1)).max(Date.UTC(8798, 11, 31))
export const timeIntervalSchema = z.strictObject({
    start: z.int(), end: z.int(), timezone: z.string().min(1).max(128), wallOnly: z.literal(true).optional(),
}).refine(({ start, end }) => start <= end)
export type TimeInterval = z.infer<typeof timeIntervalSchema>
export const comparisonModeSchema = z.enum(["previous", "year"])

const clockKey = z.string().regex(/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/)
    .refine(value => day.safeParse(value.slice(0, 10)).success)
export const clockClipSchema = z.strictObject({ key: clockKey, unit: z.enum(clockUnits) })
const key = z.union([day, clockKey])
export const calendarBoundsSchema = z.strictObject({
    from: day, to: day, today: day, unit: z.enum(chartTimeUnits).optional(),
    firstKey: key.optional(), lastKey: key.optional(),
    keys: z.array(key).max(MAX_TIME_BUCKETS).optional(),
    anchor: anchorSchema.optional(), interval: timeIntervalSchema.optional(),
    matches: z.array(z.strictObject({ key, period: z.string().min(1).max(128) })).max(MAX_TIME_BUCKETS).optional(),
})
export type CalendarBounds = z.infer<typeof calendarBoundsSchema>
