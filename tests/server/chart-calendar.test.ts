import assert from "node:assert/strict"
import test from "node:test"
import { interval, bucket, calendarSlots, step, drillWindow, chartRequest, pinTime,
    defaultTime, displayedRequest, periodLabel } from "../../src/components/workspace-blocks/chart/calendar.js"
import { comparisonRead } from "../../src/components/workspace-blocks/chart/comparison.js"
import { projectTimeline } from "../../src/components/workspace-blocks/chart/timeline.js"
import { serverCalendar, serverToday, syncServerCalendar } from "../../src/services/api/server-calendar.js"
import { TIME_ZONE_HEADER } from "../../shared/schemas/time-range.js"
import { resolveTimeRange } from "../../shared/calendar-days.js"
import { chartLinkParamsSchema } from "../../shared/schemas/workspace-query.js"
import { chartTimeSchema } from "../../shared/schemas/workspace-blocks/chart.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const component = { type: "chart", id: "daily", title: "活跃", queryId: "q", xField: "period", yField: "visitors", chartType: "line" } as const

test("relative windows include the current day, Monday starts weeks, leap days and quarter boundaries survive", () => {
    const day = (key: string) => new Date(key + "T12:00:00")
    const { from, to } = resolveTimeRange({ type: "rolling", unit: "day", count: 7 }, day("2024-03-03"))
    assert.deepEqual({ from, to }, { from: "2024-02-26", to: "2024-03-03" })
    assert.equal(resolveTimeRange({ type: "calendar", unit: "week", throughToday: true }, day("2025-01-01")).from, "2024-12-30")
    assert.equal(resolveTimeRange({ type: "calendar", unit: "quarter", throughToday: true }, day("2025-06-30")).from, "2025-04-01")
    assert.equal(resolveTimeRange({ type: "calendar", unit: "day", offset: -1 }, day("2026-01-01")).to, "2025-12-31")
    assert.equal(step("2025-12-31 23:00:00", "hour"), "2026-01-01 00:00:00")
    assert.equal(bucket("2025-12-31", "week"), "2025-12-29")
    assert.equal(step("2024-10-01", "quarter"), "2025-01-01")
})

test("calendar holes are distinct from zero and null; a truncated response never fills unseen tails", () => {
    const range = { range: { type: "fixed", from: "2025-01-01", to: "2025-01-05" } } as const
    const window = interval(range)
    const keys = ["2025-01-02", "2025-01-04"]
    const points = [{ label: keys[0]!, original: "0", value: 0 }, { label: keys[1]!, original: "—", value: null }]
    const rows = keys.map((period) => ({ period }))
    const timeline = projectTimeline(points, rows, component, range, window, false)
    assert.equal(timeline.missing, 3)
    assert.deepEqual(timeline.series.map((item) => item.original), ["无记录", "0", "无记录", "—", "无记录"])
    assert.deepEqual(projectTimeline(points, rows, component, { ...range, fill: "zero" }, window, true)
        .series.map((p) => p.value), [0, null, null])
    assert.equal(calendarSlots(keys, { ...window, to: "2050-01-01" }, false), undefined)
})

test("drilling respects partial periods and leap-year cutoffs", () => {
    assert.deepEqual(drillWindow({ unit:"month",from:"2024-02-20",to:"2024-03-05" }, "2024-02-01"),
        { range: { type: "fixed", from: "2024-02-20", to: "2024-02-29" }, unit: "day" })
    const hour = drillWindow({ unit: "hour" }, "2025-01-01 03:00:00")
    assert.deepEqual(hour, { range: { type: "fixed", from: "2025-01-01", to: "2025-01-01" },
        unit: "minute", clip: { key: "2025-01-01 03:00:00", unit: "hour" } })
    assert.ok(chartLinkParamsSchema.safeParse({ componentId: "daily", value: "2025-01-01 03:04:00", chart: hour }).success)
    assert.equal(drillWindow({ unit: "second" }, "2025-01-01 03:00:01"), undefined)
})

test("time settings require a time dimension and a validated custom interval", () => {
    const verify = (time: object, timed = true) => workspaceDocumentSchema.safeParse({
        title: "统计", version: 2, components: [{ ...component, time }],
        queries: [{ id: "q", datasourceId: "11111111-1111-4111-8111-111111111111", table: "users", fields: ["period", "visitors"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT DATE(ts) AS period, COUNT(DISTINCT id) AS visitors FROM users GROUP BY DATE(ts)",
            timeAxis: timed ? { field: "ts", as: "period", unit: "day" } : undefined }],
    }).success
    const time = { range: { type: "rolling", unit: "day", count: 15 } }
    assert.ok(verify(time))
    assert.ok(!verify(time, false))
    assert.ok(!verify({ range: { type: "fixed", from: "2025-02-29", to: "2025-03-01" } }))
    assert.ok(!verify({ range: { type: "fixed", from: "2025-03-02", to: "2025-03-01" } }))
    assert.ok(!verify({ range: "today" }))
    assert.ok(!verify({ range: "custom", from: "2025-01-01", to: "2025-01-02" }))
})

test("the chart sends the rule, renders server boundaries and never fills outside an hourly window", () => {
    const range = { type: "rolling", unit: "hour", count: 2 } as const
    const time = { range, unit: "hour", fill: "zero" } as const
    assert.deepEqual(chartRequest(time), { range, unit: "hour" })
    assert.deepEqual(interval(time), { unit: "hour" })
    const window = interval(time, {
        from: "2024-08-31", to: "2024-09-01", today: "2024-09-01", firstKey: "2024-08-31 23:00:00", lastKey: "2024-09-01 01:00:00",
    })
    assert.deepEqual(calendarSlots(["2024-09-01 00:00:00"], window, false),
        ["2024-08-31 23:00:00", "2024-09-01 00:00:00", "2024-09-01 01:00:00"])
})

test("automatic display, drill, baseline and link reuse the resolved minute without persisting a layout budget", () => {
    const range = { type: "rolling", unit: "minute", count: 30 } as const
    const anchor = Date.parse("2026-05-03T12:00:00Z")
    const time = { range, fill: "gap" } as const
    assert.deepEqual(chartRequest(time, 30), { range, targetPoints: 30 })
    assert.deepEqual(chartRequest({ ...time, unit: "5m" }, 60), { range, unit: "5m" })
    assert.equal(chartTimeSchema.safeParse(chartRequest(time, 30)).success, false)
    assert.deepEqual(defaultTime(undefined, "5m"), { unit: "5m" })
    assert.deepEqual(defaultTime(time, "5m"), time)
    assert.equal(interval(time, undefined, "5m").unit, "5m")
    const key = "2026-05-03 11:30:00"
    const window = interval(time, {
        from: "2026-05-03", to: "2026-05-03", today: "2026-05-03", firstKey: key, lastKey: "2026-05-03 11:59:00",
        unit: "minute", anchor, interval: { start: anchor - 1_800_000, end: anchor, timezone: "UTC" },
    })
    assert.equal(window.unit, "minute")
    assert.equal(calendarSlots([key], window, false)?.length, 30)
    assert.equal(periodLabel(key, window.unit), "2026-05-03 11:30")
    const primary = { range, unit: "minute", anchor }
    assert.deepEqual(displayedRequest(time, window), primary)
    assert.deepEqual(comparisonRead(time, window, "previous")?.params, { ...primary, compare: "previous" })
    const drill = drillWindow(window, key, time)!
    assert.deepEqual(drill, { range, unit: "second", anchor, clip: { key, unit: "minute" } })
    assert.equal(periodLabel("2026-05-03 11:30:05", drill.unit!), "2026-05-03 11:30:05")
    assert.ok(chartLinkParamsSchema.safeParse({ componentId: "daily", value: key, chart: drill }).success)
    assert.deepEqual(chartRequest(pinTime(time, window), 30), { range, anchor, targetPoints: 30 })
    const inside = drillWindow({ ...window, unit: "hour" }, "2026-05-03 11:00:00", { ...drill, unit: "hour" })
    assert.deepEqual(inside?.clip, drill.clip)
    const overlap = drillWindow({ ...window, unit: "10s" }, "2026-05-03 11:30:10",
        { ...drill, unit: "10s", clip: { key: "2026-05-03 11:30:15", unit: "15s" } })
    assert.deepEqual(overlap?.clip, { key: "2026-05-03 11:30:15", unit: "5s" })
})

test("sub-minute slots follow real service labels, preserve real holes and skip missing local times", () => {
    const first = "2026-03-08 01:59:50"
    const last = "2026-03-08 03:00:00"
    const keys = [first, "2026-03-08 01:59:55", last]
    const window = interval({ range: { type: "rolling", unit: "second", count: 15 } }, {
        today: "2026-03-08", from: "2026-03-08", to: "2026-03-08", unit: "5s", firstKey: first, lastKey: last, keys,
    })
    assert.deepEqual(calendarSlots([first, last], window, false), keys)
    assert.deepEqual(calendarSlots([first], window, true), [first])
    const wall = "2026-03-08 02:05:00"
    assert.ok(calendarSlots([first, wall, last], window, false)?.includes(wall))
    assert.equal(periodLabel(first, "5s"), first)
    assert.equal(periodLabel(bucket(first, "15m"), "15m"), "2026-03-08 01:45")
})

test("use the service's day despite a skewed client clock, crossing midnight and DST in its timezone", t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2019-03-02T00:00:00Z") })
    const sync = (iso: string) => syncServerCalendar(new Headers({
        [TIME_ZONE_HEADER]: "America/Los_Angeles", Date: new Date(iso).toUTCString(),
    }))
    sync("2026-03-08T07:59:30Z")
    assert.deepEqual(serverCalendar(), { today: "2026-03-07", revision: 0 })
    t.mock.timers.tick(60_000)
    assert.equal(serverToday(), "2026-03-08")
    sync("2026-03-08T08:00:30Z")
    assert.deepEqual(serverCalendar(), { today: "2026-03-08", revision: 1 })
    sync("2026-03-08T07:59:30Z")
    assert.equal(serverToday(), "2026-03-08")
    t.mock.timers.tick(23 * 3_600_000)
    assert.equal(serverToday(), "2026-03-09")
})

test("a precise drill, its parent and any linked point stay pinned to the primary instant without persisting it", () => {
    const range = { type: "rolling", unit: "hour", count: 48 } as const
    const time = { range, unit: "month", fill: "zero" } as const
    const anchor = Date.parse("2026-06-01T12:23:45.123Z")
    const window = interval(time, { from: "2026-05-30", to: "2026-06-01", today: "2026-06-01", anchor,
        interval: { start: anchor - 48 * 3_600_000, end: anchor, timezone: "UTC" } })
    const parent = pinTime(time, window)
    const drilled = drillWindow(window, "2026-05-01", time)!
    const clip = { from: "2026-05-30", to: "2026-05-31" }
    assert.deepEqual(chartRequest(parent), { range, unit: "month", anchor })
    assert.deepEqual(chartRequest(drilled), { range, unit: "day", anchor, clip })
    const link = { componentId: "trend", value: clip.from, chart: chartRequest(drilled) }
    assert.deepEqual(chartLinkParamsSchema.parse(link), link)
    assert.equal(chartLinkParamsSchema.safeParse({ ...link, chart: { ...link.chart, compare: "previous" } }).success, false)
    assert.equal(chartTimeSchema.safeParse(drilled).success, false)
    assert.equal(chartTimeSchema.safeParse(parent).success, false)
    assert.equal(drillWindow({ ...window, anchor: undefined }, "2026-05-01", time), undefined)
    assert.deepEqual(chartRequest(time), { range, unit: "month" })
})
