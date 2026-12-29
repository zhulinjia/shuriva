import assert from "node:assert/strict"
import { button, by, region, text } from "./fixtures/transform-editor.js"
import { proposals } from "./fixtures/transform-proposals.ts"
import { componentScenario } from "./fixtures/transform-workspace.js"

async function checkBarValues(chart) {
    const bars = chart.locator(".recharts-bar-rectangle path")
    await bars.nth(2).waitFor()
    assert.equal(await bars.count(), 3)
    assert.equal(await chart.locator("details, table").count(), 0)
    const tip = chart.locator("[data-chart]").getByRole("status")
    for (const [index, name] of ["Alpha", "Beta", "Gamma"].entries()) {
        await bars.nth(index).hover()
        await text(tip, name).waitFor()
        await text(tip, "id · " + (index + 1) * 10).waitFor()
    }
}

async function otherComponents(page, edit, endpoint) {
    const chart = region(page, "编号图")
    const metric = region(page, "首项编号")
    const detail = region(page, "首项详情")
    await edit.propose(proposals.plus)
    await button(edit.dialog, "检查语法").click()
    await edit.dialog.getByRole("status").filter({ hasText: "语法检查通过" }).waitFor()
    await edit.preview()
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["2", "3", "4"])
    await edit.cancel()
    await edit.propose(proposals.invalid)
    await edit.trial.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "有限数值" }).waitFor()
    await edit.cancel()
    await edit.unchanged()
    await edit.apply(proposals.scale)
    await checkBarValues(chart)
    await edit.preview(proposals.metric)
    assert.deepEqual(await edit.dialog.getByLabel("目标字段").locator("option").allTextContents(), ["id"])
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["序号-1-Alpha-new"])
    // The server commits this revision, but the browser loses the response. It must reread, never repeat a PUT.
    let updates = 0
    const observe = (request) => { if (request.method() === "PUT" && request.url() === endpoint) updates++ }
    page.on("request", observe)
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "PUT") return route.continue()
        const response = await route.fetch()
        assert.equal(response.status(), 200)
        await route.abort("failed")
    }, { times: 1 })
    await edit.write(edit.activate, "GET")
    page.off("request", observe)
    assert.equal(updates, 1)
    await text(metric, "序号-1-Alpha-new").waitFor()
    await edit.preview(proposals.detail)
    await edit.write(edit.activate)
    await text(detail, "详情-5-new").waitFor()
    await edit.open("首项详情", "name")
    const target = edit.dialog.getByLabel("目标字段", { exact: true })
    // Previously approved inputs remain stable. A new implicit selection excludes already scripted siblings.
    for (const field of ["status", "id"]) {
        const dependency = target.locator('option[value="' + field + '"]')
        assert.equal(await dependency.evaluate((option) => option.matches(":disabled")), false)
        assert.equal(await dependency.innerText(), field)
    }
    await target.press("ArrowDown")
    assert.equal(await target.inputValue(), "status")
    await edit.cancel()
    await edit.preview(proposals.status)
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["状态-1-new"])
    await edit.write(edit.activate)
    await text(detail, "详情-5-new").waitFor()
    await text(detail, "状态-1-new").waitFor()
    const table = region(page, "处理列表")
    const drawer = by(page, "dialog", "行详情")
    await button(table, "查看详情：1").click()
    await text(drawer, "Alpha").waitFor()
    await button(drawer, "关闭详情").click()
    await edit.apply(proposals.drawer, () => button(table, "查看详情：1").click())
    // The table may close its drawer while reloading the saved revision, after the script dialog exits.
    const transformed = text(drawer, "抽屉-5")
    const reopen = button(table, "查看详情：1")
    await transformed.or(reopen).first().waitFor()
    if (!await transformed.isVisible()) await reopen.click()
    await transformed.waitFor()
    await button(drawer, "下一条").click()
    await text(drawer, "抽屉-4").waitFor()
    assert.doesNotMatch(await drawer.innerText(), /Alpha|Beta|抽屉-5/)
    await button(drawer, "关闭详情").click()
    await page.reload()
    await by(table, "cell", "=safe-4").waitFor()
    await by(region(page, "原始列表"), "cell", "Beta").waitFor()
    await text(metric, "序号-1-Alpha-new").waitFor()
    await text(detail, "详情-5-new").waitFor()
    await text(detail, "状态-1-new").waitFor()
    await checkBarValues(chart)
    await button(table, "查看详情：2").click()
    await text(drawer, "抽屉-4").waitFor()
    await button(drawer, "关闭详情").click()
    await edit.unchanged()
}

export default function transformViews(page, origin) {
    return componentScenario(page, origin, async (edit, endpoint) => {
        await edit.apply(proposals.length)
        await otherComponents(page, edit, endpoint)
        const total = region(page, proposals.count.title)
        await text(total, "3").waitFor()
        await edit.apply(proposals.count)
        await text(total, "(3)").waitFor()
        await page.reload()
        await text(total, "(3)").waitFor()
        console.log("Chart, metric, lost response, detail, drawer and count passed")
    }, [{ id: "aggregate", type: "count", queryId: "q", title: proposals.count.title }])
}
