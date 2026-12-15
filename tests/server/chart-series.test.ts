import assert from "node:assert/strict"
import test from "node:test"
import { chartTypeIssue, chartTypeNames, type ChartType } from "../../shared/schemas/workspace-blocks/chart.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"

const chart: Chart = { type: "chart", chartType: "line", id: "chart", title: "统计", queryId: "q", xField: "day", yField: "n" }
test("chart geometry requires appropriate dimensions and a consistent unit per numeric axis", () => {
    const check = (chartType: ChartType, config: Partial<Chart> = {}) => chartTypeIssue({ ...chart, chartType, ...config })
    for (const type of Object.keys(chartTypeNames) as ChartType[]) {
        assert.equal(!!check(type), ["combo", "stackedArea", "stackedBar", "heatmap"].includes(type))
    }
    const money = { field: "amount", format: { format: "currency", scale: "cents" } } as const
    assert.ok(check("bar", { series: [money] }))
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
    ], undefined, { range: "all" }, { unit: "day" })
    assert.equal(result.metrics[1]?.name, "金额")
    assert.deepEqual(result.slots.map((s) => s.indices[0]), [1, undefined, 0])
    assert.equal(result.slots[2]?.originals[1], "9007199254740993.01")
    assert.deepEqual(result.slots[1]?.originals, ["无记录", "无记录"])
})
test("a missing bucket in a ranking page cannot be presented as a zero", () => {
    const result = projectSeries(chart, [{day:"2026-01-01",n:10},{day:"2026-01-03",n:9}],
        undefined,{range:"all",fill:"zero"},{unit:"day"},true)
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
