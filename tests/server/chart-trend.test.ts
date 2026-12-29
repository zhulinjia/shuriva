import { derivedInputs } from "../../src/components/workspace-blocks/chart/derived.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { documentFor } from "./fixture.js"
import assert from "node:assert/strict"
import test from "node:test"
import { comparePeriod, comparisonWindow } from "../../src/components/workspace-blocks/chart/comparison.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"
import { explainTrend } from "../../src/components/workspace-blocks/chart/trend.js"

const chart: Chart = {
    id: "c", title: "趋势", type: "chart", chartType: "line", xField: "day", yField: "value", queryId: "q",
    analysis: { summary: true },
}
const window = { unit: "day", from: "2024-02-28", to: "2024-03-01" } as const
const rows = [{ day: window.from, value: -1000 }, { day: "2024-02-29", value: 5000 }, { day: window.to, value: -500 }]
const full = projectSeries(chart, rows, undefined, undefined, window)

test("explain endpoints for the visible interval without assuming monotonicity or summing non-additive measures", () => {
    const summary = explainTrend(chart, full, window, false)!
    assert.match(summary.headline, /首尾变化 0\.5/)
    assert.match(summary.basis, /中间各期可能波动/)
    const zoom = { ...full, slots: full.slots.slice(1) }
    assert.match(explainTrend(chart, zoom, window, false)!.headline, /2024-02-29.*-1\.1/)
    assert.equal(explainTrend(chart, full, window, true), undefined)
    assert.equal(explainTrend(chart, { ...full, warning: "重复时段" }, window, false), undefined)
    assert.equal(explainTrend({ ...chart, analysis: { summary: true, top: 2 } }, full, window, false), undefined)
})

test("leap day is unmatched, zero is not a denominator and filled values are not observations", () => {
    const compare: Chart = { ...chart, analysis: { comparison: "year" } }
    const plan = comparisonWindow(window, "year")!
    const plot = projectSeries(compare, [{ day: "2023-02-28", value: 100 }, { day: "2023-03-01", value: 0 }],
        undefined, undefined, plan.other)
    const combined = comparePeriod(full, compare, { plan, plot }, false)
    const summary = explainTrend(compare, combined, window, false)!
    assert.match(summary.headline, /2023-03-01.*基期为 0/)
    assert.match(summary.basis, /其中 1 个可计算/)
    assert.match(combined.slots[1]!.baseline!.change, /闰日/)
    const filled = projectSeries(chart, rows.slice(1), undefined, { unit: window.unit, range: { type: "fixed", from: window.from, to: window.to }, fill: "zero" }, window)
    assert.match(explainTrend(chart, filled, window, false)!.headline, /缺少实测值/)
    assert.match(comparePeriod(filled, compare, { plan, plot }, false).slots[0]!.baseline!.change, /不完整/)
    assert.equal(explainTrend(compare, comparePeriod(full, compare, { plan, plot }, true), window, false), undefined)
})

test("partial buckets show their actual dates, and trend math follows plotted decimals", () => {
    const week = { unit: "week", from: "2026-05-02", to: "2026-05-02" } as const
    const compare: Chart = { ...chart, analysis: { comparison: "previous" } }
    const plan = comparisonWindow(week, "previous")!
    const base = projectSeries(compare, [{ day: "2026-04-27", value: ".04" }], undefined, undefined, week)
    const plot = projectSeries(compare, [{ day: "2026-04-20", value: ".02" }], undefined, undefined, plan.other)
    const combined = comparePeriod(base, compare, { plan, plot }, false)
    assert.match(explainTrend(compare, combined, week, false)!.headline, /2026-05-02.*2026-04-25.*1/)
    const invalid = projectSeries(chart, rows.map(row => ({ ...row, value: "1e309" })), undefined, undefined, window)
    assert.equal(explainTrend(chart, invalid, window, false), undefined)
    assert.equal(comparePeriod(base, compare, { plan, plot: invalid }, false).metrics.length, 1)
})

test("an exact single bucket explains both periods in the server timezone, including partial minutes", () => {
    const compare: Chart = { ...chart, analysis: { comparison: "previous" } }
    const window = { unit: "day", from: "2026-05-02", to: "2026-05-02", interval: {
        start: Date.parse("2026-05-02T03:40:15Z"), end: Date.parse("2026-05-02T04:40:15Z"), timezone: "Asia/Shanghai",
    } } as const
    const period = "2026-05-02 10:40:15 至 2026-05-02 11:40:15"
    const read = (value: number) => projectSeries(compare, [{ day: window.from, value }], undefined, undefined, window)
    const combined = comparePeriod(read(3), compare, { matches: [{ key: window.from, period }], plot: read(2) }, false)
    assert.equal(combined.slots[0]!.originals[1], "2")
    assert.ok(combined.slots[0]!.notes?.some(note => note.includes(period)))
    assert.equal(explainTrend(compare, combined, window, false)?.headline,
        "2026-05-02 11:40:15 至 2026-05-02 12:40:15 较上期 " + period + " · 0.5")
})

test("missing time slots provide zero to the owning extra series and later split groups", () => {
    const query = workspaceDocumentSchema.parse(documentFor("11111111-1111-4111-8111-111111111111")).queries[0]!
    query.timeAxis = { field: "day", as: "day", unit: "day" }
    const timed: Chart = { ...chart, analysis: undefined, time: { unit: "day", fill: "zero",
        range: { type: "fixed", from: window.from, to: window.to } } }
    const series: Chart = { ...timed, series: [{ field: "extra" }] }
    assert.deepEqual(derivedInputs(series, query, [{ ...rows[0]!, extra: 5 }, { ...rows[2]!, extra: 6 }], "extra"), ["0"])
    const split: Chart = { ...timed, splitBy: "group" }
    const grouped = rows.map(row => ({ ...row, group: "first" }))
    grouped.push({ ...rows[0]!, group: "second" })
    const projected = projectSeries(split, grouped, undefined, split.time, window)
    assert.equal(projected.slots[1]!.originals[1], "0")
    assert.ok(projected.slots[1]!.notes?.some(note => note.includes("补零")))
    assert.deepEqual(derivedInputs(split, query, grouped, "value"), ["0"])
    assert.deepEqual(derivedInputs(split, query, grouped, "day"), [])
})
