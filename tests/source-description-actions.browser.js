import assert from "node:assert/strict"

export default async function checkDirectoryActions(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const info = await (await page.request.get(origin + "/test-info")).json()
    const requests = []
    page.on("request", request => {
        if (request.url().endsWith("/descriptions") || request.method() === "DELETE") requests.push(request)
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const open = async (name, enabled) => {
        await button("添加数据源").click()
        const dialog = page.getByRole("dialog")
        const checkbox = dialog.getByRole("checkbox", { name: "AI 自动补全表和字段说明" })
        assert.ok(await checkbox.isChecked())
        if (!enabled) await checkbox.uncheck()
        await dialog.getByLabel("名称", { exact: true }).fill(name)
        await dialog.getByLabel("服务器上的数据库文件路径").fill(info.metadataPath)
        await button("测试并添加").click()
        await dialog.waitFor({ state: "hidden" })
        const row = page.getByRole("list", { name: "已连接的数据源" }).getByRole("listitem").filter({ hasText: name })
        await row.waitFor()
        return row
    }
    await page.goto(origin + "/community?section=sources")
    const manual = await open("手动说明库", false)
    assert.equal(requests.length, 0)
    const automatic = await open("自动说明库", true)
    await automatic.getByText(/已补全.*张表/).waitFor()
    const read = async url => (await page.request.get(url.replace(/descriptions$/, "schema"))).json()
    // The wide_fields view alone contains 41 columns, so this fixture requires two batches.
    assert.equal(requests.length, 2)
    const url = requests[0].url()
    assert.equal(requests[1].url(), url)
    assert.ok(requests[1].postDataJSON().cursor)
    const saved = (await read(url)).preferences
    assert.ok(saved.tables.some(table => table.description && table.columns.some(column => column.description)))
    await button("AI 补全说明 自动说明库").click()
    await automatic.getByText("授权范围内没有待补全的说明。").waitFor()
    assert.deepEqual((await read(url)).preferences, saved)

    // A search narrows the visible rows, not the scope of a whole-table fill.
    await manual.getByRole("button", { name: "查看结构" }).click()
    await page.locator("main aside").getByRole("button", { name: /^wide_fields/ }).click()
    const filter = page.getByLabel("搜索字段或说明")
    await filter.fill("field_40")
    const before = requests.length
    await button("AI 补全本表").click()
    await page.getByRole("status").filter({ hasText: "已保存表说明和 41 个字段的说明" }).waitFor()
    assert.equal(requests.length - before, 2)
    for (const request of requests.slice(before)) assert.equal(request.postDataJSON().table.name, "wide_fields")
    const fresh = await read(requests[before].url())
    assert.deepEqual(fresh.preferences.tables.map(table => table.name), ["wide_fields"])
    assert.equal(fresh.preferences.tables[0].columns.length, 41)
    await page.getByText("验收说明 field_40", { exact: true }).waitFor()
    await filter.clear()
    await page.getByText("验收说明 field_0", { exact: true }).waitFor()
    await button("编辑说明").click()
    const note = page.getByLabel("表的业务说明")
    assert.equal(await note.inputValue(), "验收说明 wide_fields")
    await note.fill("保留我的手工编辑")
    assert.ok(await button("AI 补全本表").isDisabled())
    await note.fill("验收说明 wide_fields")
    await button("AI 补全本表").click()
    await page.getByRole("status").filter({ hasText: /wide_fields.*授权范围内没有待补全/ }).waitFor()
    await button("返回数据源").click()

    await page.route("**/api/datasources/*/descriptions", route => route.abort(), { times: 1 })
    await button("AI 补全说明 手动说明库").click()
    await manual.getByRole("alert").waitFor()
    await button("AI 补全说明 手动说明库").click()
    await manual.getByText(/已补全.*张表/).waitFor()
    await button("删除数据源 手动说明库").click()
    await button("取消").click()
    assert.equal(requests.some(request => request.method() === "DELETE"), false)
    await button("删除数据源 手动说明库").click()
    await button("确认删除").click()
    await manual.waitFor({ state: "hidden" })
    assert.equal(requests.filter(request => request.method() === "DELETE").length, 1)
    assert.deepEqual((await read(url)).preferences, saved)
    await page.reload()
    await automatic.waitFor()
    assert.equal(await manual.count(), 0)
}
