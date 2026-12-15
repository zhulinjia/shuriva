import assert from "node:assert/strict"
import test from "node:test"
import { comparisonWindow, comparePeriod } from "../../src/components/workspace-blocks/chart/comparison.js"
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
