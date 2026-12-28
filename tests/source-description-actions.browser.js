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
        const checkbox = dialog.getByRole("checkbox", { name: "AI 自动分析与补全" })
        const values = dialog.getByRole("checkbox", { name: "按 AI 推荐开放分类字段取值" })
        assert.ok(await checkbox.isChecked())
        assert.equal(await values.count(), 0)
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
    const viewport = page.viewportSize()
    const actions = ["AI 分析与补全", "连接设置", "删除数据源"]
    const tooltip = action => page.getByRole("tooltip").filter({ hasText: action })
    for (const size of [viewport, { width: 390, height: 720 }]) {
        await page.setViewportSize(size)
        const widths = new Set()
        for (const action of actions) {
            const control = button(action + " 手动说明库")
            assert.equal(await control.innerText(), "")
            assert.ok(await control.locator("svg").isVisible())
            const box = await control.boundingBox()
            assert.equal(box.width, box.height)
            widths.add(box.width)
            await control.hover()
            await tooltip(action).waitFor()
            if (action === "AI 分析与补全") assert.match(await tooltip(action).innerText(), /消耗默认模型额度/)
        }
        assert.equal(widths.size, 1)
        assert.ok(await manual.evaluate(row => row.scrollWidth <= row.clientWidth))
    }
    await page.mouse.move(0, 0)
    await page.setViewportSize(viewport)
    await manual.getByRole("button", { name: "查看结构" }).focus()
    await page.keyboard.press("Tab")
    await tooltip("AI 分析与补全").waitFor()
    await page.keyboard.press("Escape")
    await tooltip("AI 分析与补全").waitFor({ state: "hidden" })
    assert.equal(requests.length, 0)
    let initial
    await page.route("**/api/datasources/*/descriptions", async route => {
        initial = await (await page.request.get(route.request().url().replace(/descriptions$/, "schema"))).json()
        await route.continue()
    }, { times: 1 })
    const automatic = await open("自动说明库", true)
    await automatic.getByText(/已补全.*张表/).waitFor()
    const read = async url => (await page.request.get(url.replace(/descriptions$/, "schema"))).json()
    // The wide_fields view alone contains 41 columns, so this fixture requires two batches.
    assert.equal(requests.length, 2)
    const url = requests[0].url()
    assert.equal(requests[1].url(), url)
    assert.ok(requests[1].postDataJSON().cursor)
    assert.equal(initial.preferences.revision, 0)
    assert.deepEqual(requests[0].postDataJSON(), {})
    assert.deepEqual(initial.preferences.access, { version: 3, tables: initial.tables.map(({ name, columns }) => ({
        name, columns: columns.map(column => ({ name: column.name, allowAiValues: false, permissionOrigin: "auto" })),
    })) })
    const saved = (await read(url)).preferences
    const enabled = structuredClone(initial.preferences.access)
    for (const table of enabled.tables) for (const field of table.columns) field.allowAiValues = true
    assert.deepEqual(saved.access, enabled)
    assert.equal(saved.tables.length, initial.tables.length)
    for (const table of initial.tables) {
        const note = saved.tables.find(item => item.name === table.name)
        assert.equal(note?.description, "验收说明 " + table.name)
        assert.ok(note.columns.some(column => column.description))
    }
    assert.ok(saved.tables.every(table => table.columns.every(column => column.analysis?.sensitivity === "normal")))
    await button("AI 分析与补全 自动说明库").click()
    await automatic.getByText("可读范围内没有待分析的字段或待补全的说明。").waitFor()
    assert.deepEqual((await read(url)).preferences, saved)

    // A search narrows the visible rows, not the scope of a whole-table fill.
    await manual.getByRole("button", { name: "查看结构" }).click()
    await page.locator("main aside").getByRole("button", { name: /^wide_fields/ }).click()
    await page.getByRole("tab", { name: "权限与分析" }).click()
    const field = name => page.getByRole("checkbox", { name: name + " AI 取值", exact: true })
    assert.ok(!await field("field_0").isChecked() && !await field("field_40").isChecked())
    await field("field_0").check()
    await field("field_40").check()
    await field("field_40").uncheck()
    await savePreferences(page)
    await page.getByRole("tab", { name: "字段结构" }).click()
    const filter = page.getByLabel("搜索字段或说明")
    await filter.fill("field_40")
    const before = requests.length
    await button("AI 分析与补全本表").click()
    await page.getByRole("status").filter({ hasText: /已补全 1 张表、41 个字段的说明。已分析 41 个字段.*自动开放取值 39 个/ }).waitFor()
    assert.equal(requests.length - before, 2)
    for (const request of requests.slice(before)) assert.equal(request.postDataJSON().table.name, "wide_fields")
    const fresh = await read(requests[before].url())
    assert.deepEqual(fresh.preferences.tables.map(table => table.name), ["wide_fields"])
    assert.equal(fresh.preferences.tables[0].columns.length, 41)
    const expected = structuredClone(enabled)
    const wide = expected.tables.find(table => table.name === "wide_fields")
    wide.columns.find(c => c.name === "field_0").permissionOrigin = "user"
    Object.assign(wide.columns.find(c => c.name === "field_40"), { permissionOrigin: "user", allowAiValues: false })
    for (const table of fresh.preferences.access.tables) {
        if (table.name === "wide_fields") assert.deepEqual(table, wide)
        else assert.ok(table.columns.every(c => !c.allowAiValues && c.permissionOrigin === "auto"))
    }
    await page.getByText("验收说明 field_40", { exact: true }).waitFor()
    await filter.clear()
    await page.getByText("验收说明 field_0", { exact: true }).waitFor()
    await button("编辑说明").click()
    const note = page.getByLabel("表的业务说明")
    assert.equal(await note.inputValue(), "验收说明 wide_fields")
    await note.fill("保留我的手工编辑")
    assert.ok(await button("AI 分析与补全本表").isDisabled())
    await note.fill("验收说明 wide_fields")
    await button("AI 分析与补全本表").click()
    await page.getByRole("status").filter({ hasText: /wide_fields.*可读范围内没有待分析/ }).waitFor()
    await page.getByRole("tab", { name: "权限与分析" }).click()
    const reanalysis = requests.length
    await button("AI 重新分析本表").click()
    await page.getByRole("status").filter({ hasText: /wide_fields.*已分析 41 个字段/ }).waitFor()
    assert.equal(requests.length - reanalysis, 2)
    for (const request of requests.slice(reanalysis)) {
        assert.ok(request.postDataJSON().reanalyze)
    }
    await button("返回数据源").click()

    const pending = Promise.withResolvers()
    await page.route("**/api/datasources/*/descriptions", async route => {
        await pending.promise
        await route.abort()
    }, { times: 1 })
    const fill = button("AI 分析与补全 手动说明库")
    await fill.click()
    try {
        assert.ok(await fill.isDisabled())
        await page.mouse.move(0, 0)
        await fill.hover({ force: true })
        await tooltip("分析与补全中").waitFor()
    } finally {
        pending.resolve()
    }
    await manual.getByRole("alert").waitFor()
    await button("AI 分析与补全 手动说明库").click()
    await manual.getByText(/已补全.*张表/).waitFor()
    assert.deepEqual((await read(requests.at(-1).url())).preferences.access, expected)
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
    await automatic.getByRole("button", { name: "查看结构" }).click()
    const navigation = page.getByRole("complementary", { name: "表和视图" })
    for (const table of saved.tables) {
        await navigation.getByTitle(table.name, { exact: true }).click()
        await page.getByRole("tabpanel", { name: "字段结构" }).getByText("表说明" + table.description, { exact: true }).waitFor()
    }
    await button("返回数据源").click()
    await checkAutomaticValues(page, requests)
    for (const request of requests) {
        if (request.url().endsWith("/descriptions")) assert.ok(!Object.hasOwn(request.postDataJSON(), "autoValues"))
    }
}

async function savePreferences(page) {
    const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
        page.getByRole("button", { name: "保存更改", exact: true }).click(),
    ])
    assert.ok(response.ok(), await response.text())
    await page.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
    return response.json()
}

async function checkAutomaticValues(page, requests) {
    const button = name => page.getByRole("button", { name, exact: true })
    const checkbox = name => page.getByRole("checkbox", { name, exact: true })
    const save = () => savePreferences(page)
    const headers = ["status", "email", ...Array.from({ length: 41 }, (_, i) => "attr_" + i)]
    const data = headers.map((_, index) => index).join(",")
    await button("添加数据源").click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("类型").selectOption("file")
    await dialog.getByLabel("选择文件").setInputFiles({
        name: "分类.csv", mimeType: "text/csv", buffer: Buffer.from(headers.join(",") + "\n" + data + "\n"),
    })
    await dialog.getByLabel("数据源名称").fill("判敏恢复测试")
    assert.equal(await checkbox("按 AI 推荐开放分类字段取值").count(), 0)
    const start = requests.length
    // Interrupt before the second batch reaches the server. The first batch must stay committed.
    await page.route("**/api/datasources/*/descriptions", route =>
        route.request().postDataJSON().cursor ? route.abort() : route.continue(), { times: 2 })
    await button("确认导入").click()
    const row = page.getByRole("listitem").filter({ hasText: "判敏恢复测试" })
    await row.getByRole("alert").filter({ hasText: /已分析.*未完成/ }).waitFor()
    const schemaUrl = requests[start].url().replace(/descriptions$/, "schema")
    const readAccess = async () => (await (await page.request.get(schemaUrl)).json()).preferences.access.tables[0].columns
    const partial = await readAccess()
    assert.ok(partial.find(column => column.name === "status").allowAiValues)
    assert.ok(!partial.find(column => column.name === "attr_40").allowAiValues)
    await button("继续分析与补全").click()
    await row.getByText(/已分析 43 个字段，敏感 1 个，不确定 1 个，自动开放取值 41 个/).waitFor()
    assert.equal(requests.length - start, 3)
    assert.deepEqual(requests.at(-1).postDataJSON(), requests.at(-2).postDataJSON())
    await row.getByRole("button", { name: "查看结构" }).click()
    const access = page.getByRole("tab", { name: "权限与分析" })
    await access.click()
    const status = checkbox("status AI 取值")
    const email = checkbox("email AI 取值")
    assert.ok(await status.isChecked())
    assert.ok(!await email.isChecked())
    assert.ok(!await checkbox("attr_0 AI 取值").isChecked())
    assert.ok(await checkbox("attr_40 AI 取值").isChecked())
    const filter = page.getByLabel("筛选权限字段")
    assert.equal(await filter.getByRole("option", { name: "建议开放取值" }).count(), 0)
    await filter.selectOption("sensitive")
    assert.ok(!await status.isVisible())
    await page.locator("summary").filter({ hasText: "敏感" }).click()
    await page.getByText("联系邮箱 · 个人联系方式").waitFor()
    await email.check()
    await filter.selectOption("normal")
    await status.uncheck()
    await filter.selectOption("all")
    assert.ok(await button("AI 重新分析本表").isDisabled())
    await save()
    await page.getByRole("tab", { name: "字段结构" }).click()
    await button("编辑说明").click()
    await page.getByLabel("字段 status 的业务说明", { exact: true }).fill("自定义状态")
    const saved = await save()
    assert.equal(saved.tables[0].columns.find(field => field.name === "status").analysis.sensitivity, "normal")
    await access.click()
    await button("AI 重新分析本表").click()
    await page.getByRole("status").filter({ hasText: /「分类」已分析 43 个字段.*自动开放取值 40 个/ }).waitFor()
    const assessed = await readAccess()
    assert.deepEqual(assessed.find(c => c.name === "status"), { name: "status", allowAiValues: false, permissionOrigin: "user" })
    assert.deepEqual(assessed.find(c => c.name === "email"), { name: "email", allowAiValues: true, permissionOrigin: "user" })
    await page.getByRole("row").filter({ has: checkbox("attr_40 AI 取值") }).getByText("不确定", { exact: true }).waitFor()
    assert.ok(await checkbox("attr_0 AI 取值").isChecked())
    assert.ok(!await checkbox("attr_40 AI 取值").isChecked())
    await filter.selectOption("manual")
    assert.ok(!await status.isChecked() && await email.isChecked())
    await filter.selectOption("normal")
    await page.getByRole("button", { name: /应用 AI 推荐/ }).click()
    assert.ok(await status.isChecked())
    await filter.selectOption("all")
    assert.ok(await email.isChecked(), "Filtered recommendations must leave unrelated manual values alone")
    await button("email 恢复 AI 推荐").click()
    assert.ok(!await email.isChecked())
    const restored = await save()
    const columns = restored.access.tables[0].columns
    assert.ok(columns.every(column => column.permissionOrigin === "auto" && column.allowAiValues === !["email", "attr_40"].includes(column.name)))
    assert.equal(restored.tables[0].columns.find(field => field.name === "status").description, "自定义状态")
    await checkbox("status 允许读取").uncheck()
    await save()
    await checkbox("status 允许读取").check()
    assert.ok(!await status.isChecked())
    assert.equal(await button("status 恢复 AI 推荐").count(), 0, "Only saved readable fields can reuse a recommendation")
    const reread = await save()
    assert.deepEqual(reread.access.tables[0].columns.find(field => field.name === "status"),
        { name: "status", permissionOrigin: "user", allowAiValues: false })
    await button("status 恢复 AI 推荐").click()
    assert.ok(await status.isChecked())
    const statusRestored = await save()
    assert.deepEqual(statusRestored.access.tables[0].columns.find(field => field.name === "status"),
        { name: "status", permissionOrigin: "auto", allowAiValues: true })
}
