import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

const editActions = [
    "修改工作台标题", "调整布局", "版本历史", "撤销", "重做", "显示脚本 · 记录表", "交给 AI 修改：记录表", "保存视图（表格视图）",
]

export default async function workspaceMode(page, origin) {
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1440, height: 800 })
    const { id, button, cell, errors, writes } = await openTable(page, origin, {
        controls: [{ id: "state", field: "status", label: "记录状态", valueType: "text", operator: "eq" }],
    })
    const workspace = origin + "/api/workspaces/" + id
    const original = await (await page.request.get(workspace)).json()
    const prompt = page.getByLabel("描述工作台需求", { exact: true })
    const filter = page.getByLabel("记录状态", { exact: true })
    const search = page.getByRole("searchbox", { name: "搜索表格" })
    const scope = page.getByLabel("搜索范围")
    const read = response => response.url() === workspace + "/query" && response.request().headers()["x-shuriva-page-info"] === "1"
    const draft = "先保留这条尚未发送的修改要求"
    const enter = button("进入使用模式")
    const back = button("返回编辑模式")

    await enter.waitFor()
    for (const name of editActions) await button(name).waitFor()
    await button("修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("未保存标题")
    assert.equal(await enter.isVisible(), false)
    await button("取消改名").click()
    await filter.fill("new")
    await button("应用筛选").click()
    await cell("Beta").waitFor({ state: "hidden" })
    await scope.selectOption("name")
    await search.fill("Gamma")
    const [filtered] = await Promise.all([page.waitForResponse(read), search.press("Enter")])
    assert.ok(filtered.ok())
    await cell("Alpha").waitFor({ state: "hidden" })
    await cell("Gamma").waitFor()
    await button("展开 AI").click()
    await prompt.fill(draft)
    const row = await cell("Gamma").elementHandle()
    let extraReads = 0
    page.on("request", request => { if (request.url() === workspace + "/query") extraReads++ })
    const assertUnchanged = async () => {
        assert.ok(await row.evaluate(node => node.isConnected), "切换模式不应重建已显示的行")
        assert.equal(await filter.inputValue(), "new")
        assert.equal(await scope.inputValue(), "name")
        assert.equal(await search.inputValue(), "Gamma")
        assert.equal(await cell("Alpha").count(), 0)
        assert.equal(await cell("Beta").count(), 0)
        await cell("Gamma").waitFor()
    }

    await enter.click()
    await back.waitFor()
    await assertUnchanged()
    for (const name of [...editActions, "展开 AI", "收起 AI", "发送"]) assert.equal(await button(name).isVisible(), false, name)
    assert.equal(await prompt.isVisible(), false)
    for (const name of ["自动刷新", "立即刷新", "高级筛选", "SQL 查询详情", "列设置"]) await button(name).waitFor()
    await button("列设置").click()
    const settings = page.getByRole("dialog", { name: "列设置" })
    await settings.waitFor()
    assert.equal(await settings.getByText("设为默认布局").count(), 0)
    assert.equal(await settings.getByText("表头与格式").count(), 0)
    await button("完成").click()
    await settings.waitFor({ state: "hidden" })
    const [details] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + "/api/workspaces/query-details"),
        button("SQL 查询详情").click(),
    ])
    assert.ok(details.ok(), await details.text())
    assert.deepEqual(details.request().postDataJSON().params, filtered.request().postDataJSON().params)
    const dialog = page.getByRole("dialog", { name: "查询详情" })
    await dialog.getByText((await details.json()).sql, { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await back.click()
    await enter.waitFor()
    await assertUnchanged()
    assert.equal(await prompt.inputValue(), draft)
    for (const name of editActions) await button(name).waitFor()

    await button("收起 AI").click()
    await page.setViewportSize({ width: 375, height: 675 })
    await enter.click()
    await back.waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.equal(extraReads, 0, "仅切换模式应复用已经加载的数据")
    const [refreshed] = await Promise.all([page.waitForResponse(read), button("立即刷新").click()])
    assert.ok(refreshed.ok())
    assert.deepEqual(refreshed.request().postDataJSON().params, filtered.request().postDataJSON().params)
    await button("清空搜索").click()
    await cell("Alpha").waitFor()
    assert.equal(await cell("Beta").count(), 0)
    await back.click()
    await enter.waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.equal(await search.inputValue(), "")
    assert.equal(await filter.inputValue(), "new")
    await button("展开 AI").waitFor()
    assert.deepEqual(await (await page.request.get(workspace)).json(), original)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
    await page.setViewportSize({ width: 1400, height: 800 })
    await button("修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("回执核对")
    let submitted = 0
    await page.route(workspace, async route => {
        if (route.request().method() !== "PUT") return route.continue()
        submitted++
        const response = await route.fetch()
        assert.ok(response.ok())
        await route.abort("failed")
    })
    const checked = page.waitForResponse(r => r.url() === workspace && r.request().method() === "GET")
    await button("应用标题").click()
    const committed = await (await checked).json()
    assert.equal(committed.revision, original.revision + 1)
    assert.equal(committed.document.title, "回执核对")
    await page.getByText("已自动保存", { exact: true }).waitFor()
    assert.equal(submitted, 1)
    // A stale successful response with the right workspace ID must be checked by reading the committed revision.
    await page.unroute(workspace)
    await page.route(workspace, async route => {
        if (route.request().method() !== "PUT") return route.continue()
        assert.ok((await route.fetch()).ok())
        await route.fulfill({ json: committed })
    })
    await button("修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("同编号旧回执")
    const reread = page.waitForResponse(r => r.url() === workspace && r.request().method() === "GET")
    await button("应用标题").click()
    const verified = await (await reread).json()
    assert.equal(verified.revision, committed.revision + 1)
    assert.equal(verified.document.title, "同编号旧回执")
    await page.getByText("已自动保存", { exact: true }).waitFor()
    // Even an identical document and expected revision cannot transfer a receipt between workspaces.
    await page.unroute(workspace)
    await page.route(workspace, route => route.fulfill({ json: {
        ...verified, id: crypto.randomUUID(), revision: verified.revision + 1,
        document: { ...verified.document, title: "错位回执" },
    } }))
    await button("修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("错位回执")
    await button("应用标题").click()
    await page.getByRole("alert").filter({ hasText: "无法确认是否保存成功" }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get("workspace"), id)
    assert.deepEqual(errors, [])
}
