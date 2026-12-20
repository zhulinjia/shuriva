import assert from "node:assert/strict"
import test from "node:test"
import { calendarSlots, interval } from "../../src/components/workspace-blocks/chart/calendar.js"
import { chartCalendar, chartWindow } from "../../server/datasources/chart-window.js"
import { localDay, rangeKey, rangeLabel, resolveTimeRange, shiftDay, usesClock } from "../../shared/calendar-days.js"
import { periodSchema, rollingLimits, timeRangeSchema, type Period, type TimeRange } from "../../shared/schemas/time-range.js"

// Date-only strings are UTC in JavaScript. Construct test instants in the local zone explicitly.
function local(stamp: string) {
    return new Date(stamp.length === 10 ? stamp + "T00:00:00" : stamp)
}

function checkWindow(range: TimeRange, at: string, start: string, end: string, lastDay: string) {
    const now = local(at)
    const input = timeRangeSchema.parse(range)
    const original = structuredClone(input)
    const window = resolveTimeRange(input, now)
    assert.deepEqual(window, { from: start.slice(0, 10), to: lastDay, start: local(start).getTime(), end: local(end).getTime(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })
    assert.deepEqual(input, original)
    assert.equal(now.getTime(), local(at).getTime())
}

test("fixed dates include the final day and never depend on today's month or year", () => {
    checkWindow({ type: "fixed", from: "2024-02-29", to: "2024-02-29" }, "2026-08-01", "2024-02-29", "2024-03-01", "2024-02-29")
    checkWindow({ type: "fixed", from: "2025-12-30", to: "2026-01-03" }, "2025-02-01", "2025-12-30", "2026-01-04", "2026-01-03")
    assert.equal(shiftDay("2000-03-01", -1), "2000-02-29")
    assert.equal(shiftDay("2100-02-28", 1), "2100-03-01")
})

test("calendar offsets use Monday weeks and complete months, quarters and years across New Year", () => {
    const now = "2025-01-05T12:34:56"
    checkWindow({ type: "calendar", unit: "day" }, now, "2025-01-05", "2025-01-06", "2025-01-05")
    checkWindow({ type: "calendar", unit: "day", offset: -1 }, "2025-01-01", "2024-12-31", "2025-01-01", "2024-12-31")
    checkWindow({ type: "calendar", unit: "week" }, now, "2024-12-30", "2025-01-06", "2025-01-05")
    checkWindow({ type: "calendar", unit: "week", offset: -1 }, "2025-01-06", "2024-12-30", "2025-01-06", "2025-01-05")
    checkWindow({ type: "calendar", unit: "month", offset: -1 }, now, "2024-12-01", "2025-01-01", "2024-12-31")
    checkWindow({ type: "calendar", unit: "quarter", offset: -1 }, now, "2024-10-01", "2025-01-01", "2024-12-31")
    checkWindow({ type: "calendar", unit: "year", offset: -1 }, now, "2024-01-01", "2025-01-01", "2024-12-31")
})

test("day numbers follow the selected month, clip the end and never invent a missing start day", () => {
    const range = { type: "calendar", unit: "month", startDay: 10, endDay: 30 } as const
    checkWindow(range, "2026-01-12", "2026-01-10", "2026-01-31", "2026-01-30")
    checkWindow(range, "2024-02-03", "2024-02-10", "2024-03-01", "2024-02-29")
    checkWindow({ ...range, offset: -1 }, "2025-03-31", "2025-02-10", "2025-03-01", "2025-02-28")
    checkWindow({ ...range, startDay: 29, endDay: 29 }, "2024-02-15", "2024-02-29", "2024-03-01", "2024-02-29")
    const empty = resolveTimeRange({ ...range, startDay: 29 }, local("2025-02-15"))
    assert.equal(empty.start, empty.end)
    assert.ok(empty.from > empty.to)
})

test("to-date ranges preserve the corresponding local time and clamp leap days in the comparison year", () => {
    const year = { type: "calendar", unit: "year", toDate: true } as const
    const now = "2024-02-29T11:12:13.456"
    checkWindow(year, now, "2024-01-01", now, "2024-02-29")
    checkWindow({ ...year, offset: -1 }, now, "2023-01-01", "2023-02-28T11:12:13.456", "2023-02-28")
    checkWindow({ type: "calendar", unit: "month", offset: -1, toDate: true }, "2024-03-31T13:25:00",
        "2024-02-01", "2024-02-29T13:25:00", "2024-02-29")
    checkWindow({ type: "calendar", unit: "week", offset: -1, toDate: true }, "2025-01-01T10:15:00",
        "2024-12-23", "2024-12-25T10:15:00", "2024-12-25")
})

test("through-today, to-date and full periods retain distinct cutoffs and share keys only for equivalent ranges", () => {
    const month = { type: "calendar", unit: "month" } as const
    const through = { ...month, throughToday: true } as const
    const now = "2024-03-15T13:25:00"
    checkWindow(through, now, "2024-03-01", "2024-03-16", "2024-03-15")
    checkWindow({ ...through, offset: -1 }, now, "2024-02-01", "2024-02-16", "2024-02-15")
    checkWindow({ ...through, offset: -1 }, "2024-03-31", "2024-02-01", "2024-03-01", "2024-02-29")
    const windows = [month, through, { ...month, toDate: true }, { ...month, endDay: 10 }] as const
    assert.equal(new Set(windows.map(rangeKey)).size, windows.length)
    assert.deepEqual(windows.map(usesClock), [false, false, true, false])
    assert.equal(rangeKey(month), rangeKey({ ...month, offset: 0, startDay: 1, endDay: 31 }))
})

test("rolling day counts include today while hours and minutes end at the exact instant, including midnight", () => {
    const day = { type: "rolling", unit: "day" } as const
    checkWindow({ ...day, count: 7 }, "2024-03-01T11:25:30", "2024-02-24", "2024-03-02", "2024-03-01")
    checkWindow({ ...day, count: 30 }, "2026-01-01T11:25:30", "2025-12-03", "2026-01-02", "2026-01-01")
    checkWindow({ ...day, count: 13 }, "2025-01-01", "2024-12-20", "2025-01-02", "2025-01-01")
    const now = "2026-01-01T00:05:19.007"
    checkWindow({ type: "rolling", unit: "minute", count: 17 }, now, "2025-12-31T23:48:19.007", now, "2026-01-01")
    checkWindow({ type: "rolling", unit: "hour", count: 37 }, now, "2025-12-30T11:05:19.007", now, "2026-01-01")
    checkWindow({ type: "rolling", unit: "hour", count: 1 }, "2026-01-01", "2025-12-31T23:00:00", "2026-01-01", "2025-12-31")
})

test("larger rolling units follow the calendar and include the current day without rounding to the current period", () => {
    const now = "2025-03-15T08:30:00"
    checkWindow({ type: "rolling", unit: "week", count: 2 }, now, "2025-03-02", "2025-03-16", "2025-03-15")
    checkWindow({ type: "rolling", unit: "month", count: 1 }, now, "2025-02-16", "2025-03-16", "2025-03-15")
    checkWindow({ type: "rolling", unit: "quarter", count: 1 }, now, "2024-12-16", "2025-03-16", "2025-03-15")
    checkWindow({ type: "rolling", unit: "year", count: 1 }, now, "2024-03-16", "2025-03-16", "2025-03-15")
    checkWindow({ type: "rolling", unit: "month", count: 1 }, "2024-02-29", "2024-02-01", "2024-03-01", "2024-02-29")
})

test("a local day can last 23 or 25 hours while a rolling 24 hours always lasts exactly 24 hours", () => {
    const zone = process.env.TZ
    try {
        process.env.TZ = "America/New_York"
        const spring = local("2026-03-08T03:30:00")
        const chart = { unit: "hour", range: { type: "rolling", unit: "hour", count: 2 } } as const
        const main = chartCalendar(chart, spring)
        const prior = chartCalendar({ ...chart, anchor: main.anchor, compare: "previous" }, spring)
        const keys = ["00", "01", "03"].map(hour => "2026-03-08 " + hour + ":00:00")
        const fixed = { unit: "hour", range: { type: "fixed", from: "2026-03-08", to: "2026-03-08" } } as const
        const dayAxis = interval(fixed, chartCalendar(fixed, spring))
        assert.equal(calendarSlots([keys[0]!], dayAxis, false)?.length, 23)
        assert.deepEqual(calendarSlots([keys[0]!], dayAxis, false)?.slice(0, 3), keys)
        assert.deepEqual(main.keys, keys)
        assert.deepEqual(prior.matches?.map(item => item.key), keys)
        const axis = interval(chart, main)
        assert.deepEqual(calendarSlots([keys[0]!], axis, false), keys)
        assert.deepEqual(calendarSlots(["2026-03-08 02:00:00"], axis, false), [...keys, "2026-03-08 02:00:00"].sort())
        for (const [day, length] of [["2024-03-10", 23], ["2024-11-03", 25]] as const) {
            const now = local(day + "T22:30:00")
            assert.equal(localDay(now), day)
            const calendar = resolveTimeRange({ type: "rolling", unit: "day", count: 1 }, now)
            assert.equal(calendar.start, local(day).getTime())
            assert.equal(calendar.end - calendar.start, length * 3_600_000)
            const elapsed = resolveTimeRange({ type: "rolling", unit: "hour", count: 24 }, now)
            assert.equal(elapsed.end, now.getTime())
            assert.equal(elapsed.end - elapsed.start, 24 * 3_600_000)
        }
    } finally {
        if (zone === undefined) delete process.env.TZ
        else process.env.TZ = zone
    }
})

test("periods and range labels use the same structured contract for all supported units", () => {
    const units = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const
    const labels = units.map(unit => {
        const period: Period = { field: "created_at", range: { type: "rolling", unit, count: 3 } }
        const label = rangeLabel(periodSchema.parse(period).range)
        assert.ok(timeRangeSchema.safeParse({ type: "rolling", unit, count: rollingLimits[unit] }).success)
        assert.ok(!timeRangeSchema.safeParse({ type: "rolling", unit, count: rollingLimits[unit] + 1 }).success)
        assert.match(label, /3/)
        return label
    })
    assert.equal(new Set(labels).size, units.length)
    assert.match(rangeLabel({ type: "calendar", unit: "month", startDay: 10, endDay: 30 }), /10.*30/)
    assert.notEqual(rangeLabel({ type: "calendar", unit: "year", offset: -1 }),
        rangeLabel({ type: "calendar", unit: "year", offset: -1, toDate: true }))
    assert.ok(rangeLabel().trim())
})

test("invalid dates, mixed contracts and retired presets are rejected instead of widening the range", () => {
    const fixed = { type: "fixed", from: "2025-02-01", to: "2025-03-01" }
    const calendar = { type: "calendar", unit: "month" }
    const rolling = { type: "rolling", unit: "hour" }
    for (const range of [
        "today", "yesterday", "last7", "last30", "thisYear", "custom", "all", { range: "last7" },
        { from: fixed.from, to: fixed.to }, { ...fixed, from: "2025-02-29" }, { ...fixed, to: "2025-04-31" },
        { ...fixed, from: "0000-01-01" }, { ...fixed, from: "2025-2-1" }, { ...fixed, to: "2025-02-15T11:30:00Z" },
        { ...fixed, from: "2025-03-02" }, { ...fixed, to: "9999-12-31" }, { ...fixed, offset: -1 },
        { ...calendar, startDay: 0 }, { ...calendar, endDay: 32 }, { ...calendar, throughToday: true, toDate: true },
        { ...calendar, throughToday: true, startDay: 10 }, { ...calendar, toDate: true, endDay: 30 },
        { ...calendar, startDay: 15, endDay: 10 }, { ...calendar, unit: "week", startDay: 1, endDay: 5 },
        { ...calendar, offset: 1.5 }, { ...calendar, unit: "hour" }, { ...calendar, toDate: false },
        rolling, { ...rolling, count: 0 }, { ...rolling, count: -3 }, { ...rolling, count: 1.5 },
        { ...rolling, count: "2" }, { ...rolling, count: 2, offset: -1 },
    ]) {
        assert.equal(timeRangeSchema.safeParse(range).success, false, JSON.stringify(range))
        assert.equal(periodSchema.safeParse({ field: "created_at", range }).success, false, JSON.stringify(range))
    }
    assert.equal(periodSchema.safeParse({ range: fixed }).success, false)
    assert.equal(periodSchema.safeParse({ field: "", range: fixed }).success, false)
})

test("calendar-to-date comparisons preserve short months across chart units and drill levels", () => {
    const range = { type: "calendar", unit: "month", toDate: true } as const
    for (const [anchor, compare, month, end] of [
        ["2026-03-31T12:34:00", "previous", "2026-02", "2026-02-28T12:34:00"],
        ["2024-02-29T12:34:00", "year", "2023-02", "2023-02-28T12:34:00"],
    ] as const) {
        const params = { range, compare, anchor: local(anchor).getTime() }
        for (const unit of ["day", "week", "month", "quarter", "year"] as const) {
            // Weekly YoY follows the ISO weekday, separately covered by the ISO week tests.
            if (unit === "week" && compare === "year") continue
            const { interval, slots } = chartWindow({ ...params, unit }, local("2027-08-01"))!
            assert.equal(interval.start, local(month + "-01").getTime())
            assert.equal(interval.end, local(end).getTime())
            assert.equal(slots!.reduce((total, slot) => total + slot.end - slot.start, 0), interval.end - interval.start)
        }
        const from = anchor.slice(0, 8) + "28"
        const window = chartWindow({ ...params, unit: "hour", clip: { from, to: anchor.slice(0, 10) } }, local("2027-08-01"))!
        assert.equal(window.slots!.length, 13)
        assert.equal(window.interval.end, local(end).getTime())
    }
})

test("a rolling comparison fixes its span before clipping and keeps the same clock across later reads", () => {
    const now = local("2026-12-20T15:30:00.123")
    const chart = { range: { type: "rolling", unit: "hour", count: 24 }, unit: "day" } as const
    const primary = chartCalendar(chart, now)
    assert.equal(primary.interval?.end, now.getTime())
    const clip = { from: "2026-12-19", to: "2026-12-19" }
    const anchored = { ...chart, anchor: primary.anchor, clip }
    const tomorrow = local("2026-12-21")
    const drill = chartCalendar(anchored, tomorrow)
    assert.equal(drill.interval?.start, local("2026-12-19T15:30:00.123").getTime())
    assert.equal(drill.interval?.end, local("2026-12-20").getTime())
    const prior = chartWindow({ ...anchored, compare: "previous" }, tomorrow)!
    assert.equal(prior.interval.start, local("2026-12-18T15:30:00.123").getTime())
    assert.equal(prior.interval.end, local("2026-12-19").getTime())
    assert.throws(() => chartWindow({ ...anchored, clip: { from: "2026-12-18", to: "2026-12-18" } }, tomorrow))
})
