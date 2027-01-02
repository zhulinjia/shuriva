import assert from "node:assert/strict"
import test from "node:test"
import { chartAppearanceOptions, chartTypeIssue, chartTypeNames, type ChartType } from "../../shared/schemas/workspace-blocks/chart.js"
import { chartFieldLabels } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"

const chart: Chart = { type: "chart", chartType: "line", id: "chart", title: "统计", queryId: "q", xField: "day", yField: "n" }
test("chart styles follow actual marks, analytical curves and split groups", () => {
    const options = (chartType: ChartType, config: Partial<Chart> = {}) => chartAppearanceOptions({ ...chart, chartType, ...config })
    assert.equal(options("bar").smooth, false)
    assert.equal(options("line").legend, false)
    for (const analysis of [{ comparison: "previous" as const }, { movingAverage: 7 }, { cumulative: true }, { share: true }]) {
        assert.ok(options("bar", { analysis }).legend)
        assert.ok(options("bar", { analysis }).smooth)
    }
    assert.equal(options("horizontalBar", { analysis: { share: true } }).legend, false)
    assert.ok(options("bar", { series: [{ field: "a", mark: "line" }] }).smooth)
    assert.ok(options("combo", { series: [{ field: "a" }] }).smooth)
    assert.equal(options("stackedBar", { splitBy: "s" }).smooth, false)
    assert.ok(options("stackedArea", { splitBy: "s" }).smooth)
    const heatmap = options("heatmap", { splitBy: "s" })
    assert.ok(heatmap.legend && !heatmap.grid && !heatmap.height && !heatmap.labels && !heatmap.smooth)
})

test("chart names align across descriptions and legends without replacing group values", () => {
    const series = [{ field: "extra", label: "图例名称", axis: "right" as const }]
    const fieldLabels = [{ field: "extra", label: "字段名称" }]
    const named = { ...chart, series, fieldLabels }
    const plot = projectSeries(named, [{ day: "A", n: 1, extra: 7 }])
    assert.equal(plot.metrics[1]?.name, chartFieldLabels(named)?.[0]?.label)
    assert.equal(plot.metrics[1]?.name, "图例名称")
    assert.equal(plot.metrics[1]?.axis, "right")
    assert.equal(fieldLabels[0]?.label, "字段名称")
    const split = projectSeries({ ...chart, splitBy: "s", fieldLabels: [{ field: "n", label: "人数" }] }, [
        { day: "A", n: 1, s: "第一组" }, { day: "A", n: 2, s: "第二组" },
    ])
    assert.deepEqual(split.metrics.map(metric => metric.name), ["第一组", "第二组"])
})
test("chart geometry requires appropriate dimensions and a consistent side for stacked series", () => {
    const check = (chartType: ChartType, config: Partial<Chart> = {}) => chartTypeIssue({ ...chart, chartType, ...config })
    for (const type of Object.keys(chartTypeNames) as ChartType[]) {
        assert.equal(!!check(type), ["combo", "stackedArea", "stackedBar", "heatmap"].includes(type))
    }
    const money = { field: "amount" } as const
    assert.equal(check("bar", { series: [money] }), undefined)
    assert.equal(check("combo", { series: [{ ...money, axis: "right" }] }), undefined)
    assert.ok(check("stackedBar", { series: [{ ...money, axis: "right" }] }))
    assert.ok(check("pie", { splitBy: "status" }))
    assert.equal(check("heatmap", { splitBy: "status" }), undefined)
})
test("keep decimal tooltip precision and source index when filling a missing time bucket", () => {
    const series = [{ field: "amount", label: "金额" }]
    const result = projectSeries({ ...chart, series }, [
        { day: "2025-01-03", n: 2, amount: "9007199254740993.01" },
        { day: "2025-01-01", n: 1, amount: null },
    ], undefined, {}, { unit: "day" })
    assert.equal(result.metrics[1]?.name, "金额")
    assert.deepEqual(result.slots.map((s) => s.indices[0]), [1, undefined, 0])
    assert.equal(result.slots[2]?.originals[1], "9007199254740993.01")
    assert.deepEqual(result.slots[1]?.originals, ["无记录", "无记录"])
})
test("a missing bucket in a ranking page cannot be presented as a zero", () => {
    const result = projectSeries(chart, [{day:"2026-01-01",n:10},{day:"2026-01-03",n:9}],
        undefined,{fill:"zero"},{unit:"day"},true)
    assert.deepEqual(result.slots.map((s) => s.values[0]), [10,null,9])
    assert.equal(result.slots[1]?.originals[0],"未返回")
})

test("data values never become chart object keys or silently overwrite duplicates", () => {
    const split = { ...chart, splitBy: "state" }
    const row = { day: "A", n: 1, state: "__proto__" }
    const result = projectSeries(split, [row, { ...row, n: 2, state: "values" }])
    assert.deepEqual(result.slots[0]?.values, [1, 2])
    assert.match(projectSeries(split, [row, row]).message!, /多条记录/)
    assert.match(projectSeries(split, Array.from({length:13}, (_, state) => ({ ...row, state }))).message!, /12/)
})
