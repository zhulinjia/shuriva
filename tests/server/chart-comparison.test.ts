import assert from "node:assert/strict"
import { chartCalendar, chartWindow } from "../../server/datasources/chart-window.js"
import { chartQueryParamsSchema } from "../../shared/schemas/workspace-query.js"
import test from "node:test"
import { comparisonWindow, comparisonRead, comparePeriod } from "../../src/components/workspace-blocks/chart/comparison.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"

test("comparison calendar alignment preserves month ends and leaves leap day unmatched", () => {
    assert.deepEqual(comparisonWindow({unit:"month",from:"2024-02-01",to:"2024-02-29"}, "previous")?.other,
        {unit:"month",from:"2024-01-01",to:"2024-01-31"})
    assert.deepEqual(comparisonWindow({unit:"day",from:"2025-01-02",to:"2025-01-08"}, "previous")?.other,
        {unit:"day",from:"2024-12-26",to:"2025-01-01"})
    assert.equal(comparisonWindow({unit:"day",from:"2024-02-29",to:"2024-02-29"}, "year"), undefined)
    assert.equal(comparisonWindow({unit:"day"}, "previous"), undefined)
    assert.deepEqual(comparisonWindow({unit:"week",from:"2026-05-04",to:"2026-05-10"}, "year")?.other,
        {unit:"week",from:"2025-05-05",to:"2025-05-11"})
    assert.deepEqual(comparisonWindow({unit:"week",from:"2025-12-29",to:"2026-01-02"}, "year")?.other,
        {unit:"week",from:"2024-12-30",to:"2025-01-03"})
    assert.equal(comparisonWindow({unit:"week",from:"2026-12-28",to:"2027-01-03"}, "year"), undefined)
    assert.deepEqual(comparisonWindow({unit:"month",from:"2025-02-01",to:"2025-02-28"}, "year")?.other,
        {unit:"month",from:"2024-02-01",to:"2024-02-29"})
})

test("automatic density changes only the axis, preserving all days in the previous period", () => {
    const now = new Date("2026-12-20T12:00:00")
    const range = { type: "rolling", unit: "day", count: 90 } as const
    const units = []
    for (const targetPoints of [24, 60]) {
        const calendar = chartCalendar({ range, targetPoints }, now)
        const window = { ...calendar, unit: calendar.unit! }
        units.push(window.unit)
        const params = chartQueryParamsSchema.parse(comparisonRead({ range }, window, "previous")!.params)
        const result = chartWindow(params, new Date("2026-12-21T05:00:00"))!
        assert.equal(result.interval.from, "2026-06-24")
        assert.equal(result.interval.to, "2026-09-21")
        assert.ok(chartCalendar(params, now).matches?.length)
    }
    assert.deepEqual(units, ["week", "day"])
})

test("growth handles scientific notation and refuses partial, zero and missing bases", () => {
    const chart: Chart = { id:"c",type:"chart",chartType:"line",xField:"period",yField:"value",title:"趋势",queryId:"q",analysis:{comparison:"previous"} }
    const current = { unit:"day",from:"2024-01-04",to:"2024-01-06" } as const
    const plan = comparisonWindow(current, "previous")!
    const base = projectSeries(chart, ["2024-01-04","2024-01-05","2024-01-06"].map((period) => ({period,value:"1.15e22"})), undefined,undefined,current)
    const plot = projectSeries(chart, [{period:"2024-01-01",value:"1e22"},{period:"2024-01-02",value:0}],undefined,undefined,plan.other)
    const combined = comparePeriod(base,chart,{plan,plot},false)
    assert.deepEqual(combined.slots.map((s) => s.notes?.[0]), ["较上期 +15.00%","较上期 基期为 0，无法计算增幅","较上期 数据不完整"])
    assert.equal(comparePeriod(base,chart,{plan,plot},true).metrics.length,1)
})

test("full days compare by matching local hours; precise baselines use only server-matched primary keys", () => {
    const day = { unit: "hour", from: "2026-05-02", to: "2026-05-02" } as const
    const plan = comparisonWindow(day, "previous")!
    assert.deepEqual(plan.other, { unit: "hour", from: "2026-05-01", to: "2026-05-01" })
    assert.equal(plan.shift("2026-05-02 13:00:00"), "2026-05-01 13:00:00")
    const chart: Chart = { id: "c", type: "chart", chartType: "line", xField: "period", yField: "value",
        title: "趋势", queryId: "q", analysis: { comparison: "previous" } }
    const anchor = Date.parse("2026-05-02T13:20:00Z")
    const range = { type: "rolling", unit: "minute", count: 60 } as const
    const clip = { from: day.from, to: day.to }
    const time = { range, unit: day.unit, clip, anchor }
    const window = { ...day, anchor, firstKey: "2026-05-02 12:00:00", lastKey: "2026-05-02 13:00:00",
        interval: { start: anchor - 3_600_000, end: anchor, timezone: "UTC" } }
    assert.equal(comparisonRead(time, day, "previous"), undefined)
    const read = comparisonRead(time, window, "previous")!
    assert.deepEqual(read.params, { unit: "hour", range, clip, anchor, compare: "previous" })
    assert.equal(read.window, window)
    const rows = (value: number) => [window.firstKey, window.lastKey].map(period => ({ period, value }))
    const base = projectSeries(chart, rows(3), undefined, time, window)
    const plot = projectSeries(chart, rows(2), undefined, time, read.window)
    const period = "2026-05-02 11:20 至 2026-05-02 12:00"
    const combined = comparePeriod(base, chart, { plot, matches: [{ key: window.firstKey, period }] }, false)
    assert.equal(combined.slots[0]?.baseline?.period, period)
    assert.equal(combined.slots[0]?.baseline?.change, "+50.00%")
    assert.equal(combined.slots[1]?.baseline?.change, "无对应时段")
    assert.equal(combined.slots[1]?.values.at(-1), null)
})
