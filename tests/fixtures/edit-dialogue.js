import { isDeepStrictEqual as same } from "node:util"

// The isolated browser regression and the opt-in real browser run share the assertions.
// Errors identify the failed invariant without copying a user's workspace into the test log.
export async function checkEditDialogue(initial, send) {
    const line = initial.document.components.find((c) => c.chartType === "line")
    const sum = initial.document.components.find((c) => c.type === "metric" && initial.document.queries
        .some((q) => q.id === c.queryId && q.annotations?.measures?.some((a) => a.as === c.field && a.fn === "sum")))
    if (!line || !sum || !initial.document.components.some((c) => c.chartType === "bar")) throw Error("dialogue seed")
    let current = initial
    let step = 0
    const turn = async (message, mutate, kind = mutate ? "draft" : "text") => {
        step++
        const expected = structuredClone(current.document)
        const chart = expected.components.find((item) => item.id === line.id)
        const metric = expected.components.find((item) => item.id === sum.id)
        const { block, saved } = await send(message, kind)
        if (block !== kind) throw Error("unexpected response " + step)
        if (saved.revision !== current.revision + Number(!!mutate)) throw Error("unexpected revision " + step)
        mutate?.(chart, metric, expected.components, saved.document)
        if (!same(saved.document, expected)) throw Error("unexpected change " + step)
        current = saved
    }
    await turn("只把折线图的标题换成「每日变化」，保留柱状图", (chart) => { chart.title = "每日变化" })
    await turn("刚才那张图太宽了，给它半行就可以了", (chart) => { chart.layout = { width: "half" } })
    await turn(sum.title + "这张指标卡按原值显示成数字，保留两位小数，不做单位换算", (_, metric, _components, saved) => {
        const bindings = saved.components.find((item) => item.id === metric.id)?.transforms
        if (bindings?.length !== 1) throw Error("expected a single metric script")
        const { id, digest, bindingFingerprint } = bindings[0]
        if (!id || !digest || !bindingFingerprint) throw Error("missing metric script binding")
        metric.transforms = [{ id, digest, bindingFingerprint, version: 1, kind: "browser-js",
            target: metric.field, scope: "value", output: "text" }]
    }, "proposal")
    await turn("把每日变化放在最上面，再把它改为整行宽", (chart, _, components) => {
        chart.layout = { width: "full" }
        components.splice(components.indexOf(chart), 1)
        components.unshift(chart)
    })
    await turn("每日变化保持在最前面，还是整行宽")
    await turn("把每日变化换成饼图")
    return current
}
