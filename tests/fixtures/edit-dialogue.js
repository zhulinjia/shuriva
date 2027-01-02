import { isDeepStrictEqual as same } from "node:util"

// The isolated browser regression and the opt-in real browser run share the assertions.
// Errors identify the failed invariant without copying a user's workspace into the test log.
export async function checkEditDialogue(initial, send) {
    const parentOf = (node, id) => node.children?.some(child => child.componentId === id)
        ? node : node.children?.map(child => parentOf(child, id)).find(Boolean)
    const line = initial.document.components.find((c) => c.chartType === "line")
    const sum = initial.document.components.find((c) => c.type === "metric" && initial.document.queries
        .some((q) => q.id === c.queryId && q.annotations?.measures?.some((a) => a.as === c.field && a.fn === "sum")))
    if (!line || !sum || !initial.document.components.some((c) => c.chartType === "bar")) throw Error("dialogue seed")
    let current = initial
    let step = 0
    const turn = async (message, mutate, kind = mutate ? "draft" : "text", needsReview = false) => {
        step++
        const expected = structuredClone(current.document)
        const chart = expected.components.find((item) => item.id === line.id)
        const metric = expected.components.find((item) => item.id === sum.id)
        const { block, saved } = await send(message, kind, needsReview)
        if (block !== kind) throw Error("unexpected response " + step)
        if (saved.revision !== current.revision + Number(!!mutate)) throw Error("unexpected revision " + step)
        mutate?.(chart, metric, expected.layout, saved.document)
        if (!same(saved.document, expected)) throw Error("unexpected change " + step)
        current = saved
    }
    await turn("只把折线图的标题换成「每日变化」，保留柱状图", (chart) => { chart.title = "每日变化" })
    // These layout edits have no visual proof. Keep the review boundary
    // explicit, independently of the final document comparison.
    await turn("刚才那张图的布局权重调整为 2", (chart, _, root) => {
        parentOf(root, chart.id).children.find(child => child.componentId === chart.id).weight = 2
    }, "draft", true)
    await turn(sum.title + "这张指标卡按原值显示成数字，保留两位小数，不做单位换算", (_, metric, _layout, saved) => {
        const bindings = saved.components.find((item) => item.id === metric.id)?.transforms
        if (bindings?.length !== 1) throw Error("expected a single metric script")
        const { id, digest, bindingFingerprint } = bindings[0]
        if (!id || !digest || !bindingFingerprint) throw Error("missing metric script binding")
        metric.transforms = [{ id, digest, bindingFingerprint, version: 1, kind: "browser-js",
            target: metric.field, scope: "value", output: "text" }]
    }, "proposal")
    await turn("把每日变化放在最上面，再恢复默认权重", (chart, _, root) => {
        const { children } = parentOf(root, chart.id)
        const [node] = children.splice(children.findIndex(child => child.componentId === chart.id), 1)
        delete node.weight
        root.children.unshift(node)
    }, "draft", true)
    await turn("每日变化保持在最前面，还是默认权重")
    await turn("把每日变化换成饼图")
    return current
}
