import assert from "node:assert/strict"
import test from "node:test"
import { analyze } from "../../src/components/workspace-blocks/chart/analysis.js"
import { projectSeries, type Chart } from "../../src/components/workspace-blocks/chart/series.js"

const base: Chart = { type: "chart", chartType: "line", id: "chart", title: "统计", queryId: "q", xField: "day", yField: "n" }
function project(chart: Chart, amounts: (number | string | null)[]) {
    const rows = amounts.map((n, index) => ({ n, day: String(index + 1) }))
    return projectSeries(chart, rows)
}

for (const [id, operator, label, matches] of [
    ["A09", "gt", "高于", [2, 4]],
    ["A10", "lt", "低于", [0, 3]],
] as const) {
    test(`${id} strict ${operator} warning uses raw decimals on both complete and partial charts`, () => {
        const chart: Chart = { ...base, analysis: { warning: 80, warningOperator: operator } }
        const plot = project(chart, [70, 80, 90, "79.99999999999999999999", "80.00000000000000000001", null])
        for (const partial of [true, false]) {
            const result = analyze(plot, chart, partial)
            assert.deepEqual(result.slots.flatMap(({ notes }, i) => notes ? [i] : []), matches)
            for (const index of matches) assert.deepEqual(result.slots[index]?.notes, [label + "预警线"])
            assert.equal(result.summary, (partial ? "当前结果中有 " : "") + "2 项" + label + "预警线")
        }
    })
}

test("configurable IQR fences use the exact multiplier and exclude neither boundary", () => {
    const plot = project({ ...base, analysis: { anomaly: true } }, ["9007199254740992.01", "9007199254740992.02", "9007199254740992.03",
        "9007199254740992.04", "9007199254740992.05"])
    for (const [anomalyMultiplier, count] of [[0.499, 2], [0.5, 0], [2, 0], [undefined, 0]] as const) {
        const output = analyze(plot, { ...base, analysis: { anomaly: true, anomalyMultiplier } }, false)
        assert.equal(output.summary, `异常值 ${count} 项（${anomalyMultiplier ?? 1.5} 倍四分位距）`)
        assert.equal(output.slots.filter(slot => slot.notes).length, count)
    }
})

test("sum, moving mean and warning compare raw decimals independently of chart coordinates", () => {
    const chart = { ...base, analysis: { cumulative: true, movingAverage: 2, summary: true, warning: 0.02 } }
    const plot = project(chart, ["9007199254740993.01", ".02", "-9.007199254740993e15"])
    const copy = structuredClone(plot)
    const result = analyze(plot, chart, false)
    assert.deepEqual(result.metrics.map((entry) => entry.name), ["n", "累计", "2 期移动平均"])
    assert.deepEqual(result.slots.map((slot) => slot.originals[1]), ["9007199254740993.01", "9007199254740993.03", "0.03"])
    assert.deepEqual(result.slots.map((slot) => slot.originals[2]), ["—", "4503599627370496.515", "-4503599627370496.49"])
    assert.deepEqual(result.slots[1]?.indices, [1, undefined, undefined])
    assert.equal(result.slots[1]?.notes, undefined)
    assert.deepEqual(result.slots[2]?.notes, ["低于预警线"])
    assert.match(result.summary!, /平均 0\.01/)
    assert.deepEqual(plot, copy)
})

test("ordinary derived values and reference lines stay in raw units, including zero", () => {
    const chart: Chart = {
        ...base,
        analysis: { summary: true, warning: 101, target: 0, cumulative: true, movingAverage: 2 },
    }
    const result = analyze(project(chart, [101, 202, 303]), chart, false)
    assert.deepEqual(result.lines?.map(({ kind, value }) => [kind, value]), [["target", 0], ["warning", 101], ["average", 202]])
    assert.deepEqual(result.slots[1]?.originals, ["202", "303", "151.5"])
    assert.equal(result.summary, "最高 303（3） · 最低 101（1） · 平均 202")
})

test("a gap stops cumulative totals and restarts the moving window, explicit zero fill counts as a real period", () => {
    const chart: Chart = { ...base, analysis: { cumulative: true, movingAverage: 2, summary: true, share: true } }
    const rows = [5, 1, 4, 3].map((day) => ({ day: "2026-05-0" + day, n: day * 2 }))
    const run = (fill: "gap" | "zero") => analyze(
        projectSeries(chart, rows, undefined, { fill }, { unit: "day" }), chart, false)
    const gap = run("gap")
    assert.deepEqual(gap.slots.map((s) => s.values[1]), [2, null, null, null, null])
    assert.deepEqual(gap.slots.map((s) => s.values[2]), [null, null, null, 7, 9])
    assert.equal(gap.metrics.length, 3)
    assert.match(gap.note!, /无法计算占比/)
    assert.match(gap.summary!, /平均 6.5/)
    const zero = run("zero")
    assert.deepEqual(zero.slots.map((s) => s.values[1]), [2, 2, 8, 16, 26])
    assert.deepEqual(zero.slots.map((s) => s.values[2]), [null, 1, 3, 7, 9])
    assert.equal(zero.slots[1]?.originals[3], "0")
    assert.match(zero.summary!, /平均 5.2/)
})

test("ranking keeps stable ties, source indices and the full denominator for shares and summary", () => {
    const chart: Chart = { ...base, chartType: "bar", analysis: { top: 2, share: true, summary: true } }
    const plot = project(chart, [3, 3, 4])
    const result = analyze(plot, chart, false)
    assert.deepEqual(result.slots.map((s) => s.indices[0]), [2, 0])
    assert.deepEqual(result.slots.map((s) => s.values), [[4, 0.4], [3, 0.3]])
    assert.deepEqual(result.slots.map((s) => s.originals[1]), ["0.4", "0.3"])
    assert.equal(result.metrics[1]?.mark, "line")
    assert.equal(result.metrics[1]?.axis, "right")
    assert.match(result.summary!, /平均 3\.333333/)
    const horizontal = analyze(plot, { ...chart, chartType: "horizontalBar" }, false)
    assert.equal(horizontal.metrics.length, 1)
    assert.deepEqual(horizontal.slots[0]?.notes, ["占比 0.4"])
    const large = analyze(project(chart, ["9007199254740992.01", "9007199254740992.02"]), chart, false)
    assert.equal(large.slots[0]?.indices[0], 1)
})

test("flag both IQR tails, count warnings separately and avoid calling short samples normal", () => {
    const chart = { ...base, analysis: { anomaly: true, warning: 0, summary: true } }
    const output = analyze(project(chart, [-10, 0, 0, 0, 0, 0, 10]), chart, false)
    assert.match(output.summary!, /1 项低于预警线 · 异常值 2 项/)
    assert.deepEqual(output.slots[0]?.notes, ["低于预警线", "异常值"])
    assert.deepEqual(output.slots.at(-1)?.notes, ["异常值"])
    assert.equal(output.slots[1]?.notes, undefined)
    const short = analyze(project(chart, [1, null, 1, 10]), chart, false)
    assert.match(short.note!, /至少需要 4/)
    assert.doesNotMatch(short.summary!, /异常值/)
})

test("truncated results or an incomplete timeline suppress derived metrics, retain pointwise warnings", () => {
    const chart = { ...base, analysis: { summary: true, anomaly: true, warning: 2, share: true, target: 6, top: 2 } }
    const input = project(chart, [1, 2, 3, 4, 30])
    for (const result of [
        analyze(input, chart, true),
        analyze({ ...input, warning: "时间轴不完整" }, { ...chart, analysis: { warning: 2, target: 6, movingAverage: 2, cumulative: true } }, false),
    ]) {
        assert.equal(result.metrics.length, 1)
        assert.equal(result.slots.length, 5)
        assert.deepEqual(result.lines?.map((line) => line.kind), ["target", "warning"])
        assert.equal(result.summary, "当前结果中有 1 项低于预警线")
        assert.match(result.note!, /范围不完整/)
    }
})

test("small decimals retain nonzero means and shares without fixed percentage rounding", () => {
    const chart = { ...base, analysis: { share: true, movingAverage: 2 } }
    const result = analyze(project(chart, [0, "0.00000001", "1e30"]), chart, false)
    assert.equal(result.slots[1]?.originals[1], "0.000000005")
    assert.equal(result.slots[1]?.values[2], 1e-38)
    const edge = analyze(project(chart, [1, "19999.0000000000000000001"]), chart, false)
    assert.ok(Number(edge.slots[0]?.originals[2]) > 0)
})

test("invalid input, negative parts, zero totals and overflow never produce fabricated curves", () => {
    const chart = { ...base, analysis: { share: true } }
    for (const values of [[0, 0], [5, -2], [1, "not a number"], [0, null]]) {
        const output = analyze(project(chart, values), chart, false)
        assert.equal(output.metrics.length, 1)
        assert.ok(output.note)
    }
    const overflow = analyze(project(chart, [1e308, 1e308]), { ...base, analysis: { cumulative: true } }, false)
    assert.equal(overflow.metrics.length, 1)
    assert.match(overflow.note!, /超出可绘制范围/)
})
