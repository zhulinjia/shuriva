import assert from "node:assert/strict"
import test from "node:test"
import { interval, bucket, calendarSlots, step, drillWindow } from "../../src/components/workspace-blocks/chart/calendar.js"
import { projectTimeline } from "../../src/components/workspace-blocks/chart/timeline.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"

const component = { type: "chart", id: "daily", title: "活跃", queryId: "q", xField: "period", yField: "visitors", chartType: "line" } as const

test("relative windows include the current day, Monday starts weeks, leap days and quarter boundaries survive", () => {
    assert.deepEqual(interval({ range: "last7" }, "2024-03-03"), { unit: "day", from: "2024-02-26", to: "2024-03-03" })
    assert.equal(interval({ range: "thisWeek" }, "2025-01-01").from, "2024-12-30")
    assert.equal(interval({ range: "thisQuarter" }, "2025-06-30").from, "2025-04-01")
    assert.equal(interval({ range: "yesterday" }, "2026-01-01").to, "2025-12-31")
    assert.equal(step("2025-12-31 23:00:00", "hour"), "2026-01-01 00:00:00")
    assert.equal(bucket("2025-12-31", "week"), "2025-12-29")
    assert.equal(step("2024-10-01", "quarter"), "2025-01-01")
})

test("calendar holes are distinct from zero and null; a truncated response never fills unseen tails", () => {
    const range = { range: "custom", from: "2025-01-01", to: "2025-01-05" } as const
    const window = interval(range, "2025-01-10")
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
        {range:"custom", unit:"day", from:"2024-02-20",to:"2024-02-29"})
    assert.equal(drillWindow({unit:"hour"}, "2025-01-01 03:00:00"),undefined)
})

test("time settings require a time dimension and a validated custom interval", () => {
    const verify = (range: string, from?: string, to?: string, timed = true) => workspaceV2DocumentSchema.safeParse({
        title: "统计", version: 2, components: [{ ...component, time: { range, from, to } }],
        queries: [{ id: "q", datasourceId: "11111111-1111-4111-8111-111111111111", table: "users", fields: ["period", "visitors"],
            groupBy: ["period"], aggregates: [{ fn: "countDistinct", field: "id", as: "visitors" }],
            timeBucket: timed ? { field: "ts", as: "period", unit: "day" } : undefined }],
    }).success
    assert.ok(verify("last7"))
    assert.ok(!verify("last7", undefined, undefined, false))
    assert.ok(!verify("custom", "2025-02-29", "2025-03-01"))
    assert.ok(!verify("custom", "2025-03-02", "2025-03-01"))
    assert.ok(!verify("today", "2025-01-01"))
})
