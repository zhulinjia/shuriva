import assert from "node:assert/strict"

export default async function mockEditor(page, origin) {
    const key = "shuriva-editor-draft-v1:customer-360"
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const sources = page.locator('a[href="/datasources"]').first()
    await page.goto(origin + "/editor/customer-360")
    const data = page.getByRole("tab", { name: "数据与模块" })
    await data.click()
    const cost = page.getByRole("checkbox", { name: "显示订单成本" })
    const baseline = await cost.isChecked()
    await cost.click()
    await page.waitForFunction((k) => sessionStorage.getItem(k) !== null, key)
    await cost.click()
    await page.waitForFunction((k) => sessionStorage.getItem(k) === null, key)
    await page.reload()
    assert.equal(await page.getByText("已恢复此浏览器中上次未保存的草稿。").count(), 0)

    await page.getByLabel("描述如何修改工作台").fill("最近 7 天")
    await button("发送修改指令").click()
    await data.click()
    await cost.click()
    await page.waitForFunction((k) => JSON.parse(sessionStorage.getItem(k))?.config.defaultDays === "7", key)
    assert.equal(await cost.isChecked(), !baseline)
    await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.dismiss()), sources.click()])
    assert.match(page.url(), /editor\/customer-360$/)

    // Hold an ordinary simulated write so navigation really races the save.
    const saveAfterLeaving = async (saveButton, input) => {
        await page.evaluate(async () => {
            const locked = Promise.withResolvers()
            const release = Promise.withResolvers()
            window.releaseDemoWrite = release.resolve
            void navigator.locks.request("shuriva-demo-v1", async () => { locked.resolve(); await release.promise })
            await locked.promise
        })
        await saveButton.click()
        assert.equal(await input.isDisabled(), true)
        await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.accept()), sources.click()])
        await page.waitForURL("**/datasources")
        await page.evaluate(async () => {
            window.releaseDemoWrite()
            await navigator.locks.request("shuriva-demo-v1", () => {})
        })
    }
    await saveAfterLeaving(button("保存更新"), cost)
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("shuriva-demo-v1"))?.workspaces.find(w => w.id === "customer-360")?.config.defaultDays === "7")
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("shuriva-demo-v1")).workspaces.find(w => w.id === "customer-360"))
    assert.equal(saved.config.showCost, !baseline)
    assert.match(page.url(), /datasources$/)

    await page.locator('a[href="/create"]').first().click()
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("创建订单和客户的业务工作台")
    await button("开始构建工作台").click()
    const title = page.getByRole("textbox", { name: "工作台名称" })
    await title.fill("新的独立草稿")
    await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.dismiss()), sources.click()])
    assert.equal(await title.inputValue(), "新的独立草稿")
    await saveAfterLeaving(button("保存工作台"), title)
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("shuriva-demo-v1")).workspaces.some(w => w.title === "新的独立草稿"))
    assert.match(page.url(), /datasources$/)
}
