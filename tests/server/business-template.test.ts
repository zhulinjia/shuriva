import test from "node:test"
import assert from "node:assert/strict"
import { chartTimeUnits } from "../../shared/time-grain.js"
import { comparisons, detailRequest, initialTemplate, intervals, periods, templates, templateRequest } from "../../src/components/create/business-template.js"

test("request a trend first and only offer point details after the owning chart exists", () => {
    const keys = <T extends object>(items: T) => Object.keys(items) as (keyof T)[]
    const distinct = new Set()
    for (const kind of keys(templates)) for (const period of keys(periods)) for (const unit of keys(intervals)) {
        for (const compare of keys(comparisons)) {
            const text = templateRequest({ kind, period, unit, compare })
            assert.ok(text.includes(templates[kind].measure))
            assert.ok(text.includes(periods[period]) && text.includes(intervals[unit]))
            assert.doesNotMatch(text, /侧边栏|点击|明细/)
            assert.ok(detailRequest(kind).includes(templates[kind].subject))
            assert.match(detailRequest(kind), /折线图.*侧边栏.*其他组件不变/)
            assert.equal(text.includes("对比"), compare !== "none")
            assert.doesNotMatch(text, /undefined|\[object|SELECT|INSERT|UPDATE|DELETE/)
            distinct.add(text)
        }
    }
    assert.deepEqual(keys(intervals), ["auto", ...chartTimeUnits])
    assert.equal(distinct.size, keys(templates).length * keys(periods).length * keys(intervals).length * keys(comparisons).length)
    assert.match(templateRequest(initialTemplate), /注册时间.*用户标识去重.*自动选择时间粒度/)
    assert.match(templateRequest({ ...initialTemplate, unit: "5m" }), /按5 分钟展示趋势折线图/)
})
