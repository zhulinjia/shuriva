import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

async function fits(container) {
    const sizes = await container.evaluate(panel => ({
        viewport: window.innerWidth,
        page: document.documentElement.scrollWidth,
        panel: panel.clientWidth,
        content: panel.scrollWidth,
    }))
    assert.ok(sizes.page <= sizes.viewport + 1 && sizes.content <= sizes.panel + 1, JSON.stringify(sizes))
}

export default async function fieldPermissions(initial, origin) {
    const context = await initial.context().browser().newContext({ viewport: { width: 1280, height: 720 } })
    try {
        await verify(await context.newPage(), origin)
    } finally {
        await context.close()
    }
}

async function verify(page, origin) {
    page.setDefaultTimeout(12_000)
    const { checkbox, errors, writes } = await openTable(page, origin)
    const matrix = page.getByRole("table", { name: "字段权限" })
    const search = page.getByLabel("搜索权限字段")
    const rule = access => access.tables.find(table => table.name === "records")
    async function manage(target = page) {
        await target.goto(origin + "/community")
        await target.getByRole("button", { name: "数据源", exact: true }).click()
        await target.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
        await target.locator("main aside").getByRole("button", { name: /^records/ }).click()
        await target.getByRole("tab", { name: "权限与分析" }).click()
        await target.getByRole("table", { name: "字段权限" }).waitFor()
    }
    async function savePreferences(target = page) {
        const [response] = await Promise.all([
            target.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
            target.getByRole("button", { name: "保存更改", exact: true }).click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        await target.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
        return response.json()
    }
    const save = async target => (await savePreferences(target)).access

    await manage()
    await fits(page.getByRole("tabpanel"))
    assert.equal(await matrix.getByRole("columnheader").count(), 3)
    const all = checkbox("当前结果全部读取")
    const ai = checkbox("当前结果全部AI 取值")
    assert.ok(await all.isChecked() && !await ai.isChecked())
    assert.equal(await matrix.getByText("未分析").count(), 3)
    assert.ok(await page.getByRole("button", { name: /应用 AI 推荐/ }).isDisabled())
    await search.fill("name")
    await ai.check()
    const first = rule(await save())
    assert.deepEqual(first.columns.find(field => field.name === "name"), { name: "name", allowAiValues: true, permissionOrigin: "user" })
    assert.ok(first.columns.filter(field => field.name !== "name").every(field => !field.allowAiValues && field.permissionOrigin === "auto"))
    await manage()
    assert.ok(await checkbox("name AI 取值").isChecked())
    assert.ok(await checkbox("name 允许读取").isChecked())
    const filter = page.getByLabel("筛选权限字段")
    for (const value of ["values", "manual"]) {
        await filter.selectOption(value)
        assert.equal(await matrix.locator("tbody tr").count(), 1)
        assert.ok(await checkbox("name AI 取值").isVisible())
    }
    await filter.selectOption("all")
    await search.fill("name")
    await all.uncheck()
    assert.ok(await ai.isDisabled())
    const reduced = rule(await save())
    assert.deepEqual(reduced.columns.map(field => field.name), ["id", "status"])
    await manage()
    assert.ok(await checkbox("name AI 取值").isDisabled())
    await checkbox("name 允许读取").check()
    assert.ok(!(await checkbox("name AI 取值").isChecked()))
    const restored = rule(await save())
    assert.deepEqual(restored.columns.find(field => field.name === "name"), { name: "name", allowAiValues: false, permissionOrigin: "user" })
    await ai.check()
    assert.ok(rule(await save()).columns.every(field => field.allowAiValues && field.permissionOrigin === "user"))
    await search.fill("no_such_column")
    await page.getByText("没有匹配的字段。").waitFor()
    assert.ok(await ai.isDisabled() && await all.isDisabled())
    await search.clear()
    await page.setViewportSize({ width: 360, height: 740 })
    await fits(page.getByRole("tabpanel"))
    assert.deepEqual(errors, [])
    assert.ok(writes.every(url => url.endsWith("/metadata")))
}
