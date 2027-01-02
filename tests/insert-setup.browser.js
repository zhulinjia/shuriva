import assert from "node:assert/strict"

export default async function insertSetup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (url, data) => {
        const result = await page.request.post(origin + "/api" + url, { headers, data })
        assert.ok(result.ok(), await result.text())
        return result.json()
    }
    await post("/auth/login", { username: "admin", password: "shuriva" })
    const [db] = await (await page.request.get(origin + "/api/datasources")).json()
    const saved = await post("/workspaces", {
        version: 3, title: "名单", queries: [{
            id: "q",
            datasourceId: db.id,
            table: "records",
            fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name, status FROM records",
            identity: "id",
        }],
        components: [{ type: "table", id: "table", title: "记录表", queryId: "q", columns: [{ field: "name", label: "姓名" }] }],
    })
    const url = origin + "/api/workspaces/" + saved.id
    const writes = []
    const reads = []
    page.on("request", req => {
        if (req.url().startsWith(origin + "/api/database/")) writes.push(req.url())
        if (req.url() === url + "/query") reads.push(req.postDataJSON().componentId)
    })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    const button = name => page.getByRole("button", { name, exact: true })
    await button("调整布局").click()
    await button("管理组件 记录表").click()
    const dialog = page.getByRole("dialog", { name: "选择新增字段" })
    await page.getByRole("menuitem", { name: "添加新增按钮" }).click()
    await button("添加到布局").click()
    await dialog.getByRole("alert").waitFor()
    const status = dialog.getByRole("checkbox", { name: "status", exact: true })
    await status.check()
    await dialog.getByText("按钮弹窗预览").waitFor()
    await dialog.getByRole("button", { name: "取消", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await button("管理组件 记录表").click()
    await page.getByRole("menuitem", { name: "添加独立表单" }).click()
    await status.waitFor()
    assert.equal(await status.isChecked(), false)
    await status.check()
    await dialog.getByRole("checkbox", { name: "姓名", exact: true }).check()
    assert.equal(await dialog.getByLabel("name标签").inputValue(), "姓名")
    await dialog.getByLabel("name标签").fill(" 客户姓名 ")
    await dialog.getByLabel("姓名必填").check()
    await dialog.getByLabel("姓名输入方式").selectOption("textarea")
    await button("上移 name").click()
    const preview = dialog.getByRole("region", { name: "表单预览" })
    assert.equal(await preview.getByRole("textbox", { name: "客户姓名" }).isDisabled(), true)
    assert.deepEqual(await preview.locator("label").allTextContents(), ["客户姓名 *", "status"])
    assert.equal(await preview.locator("textarea:disabled").count(), 1)
    await page.setViewportSize({ width: 390, height: 800 })
    assert.equal(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth), true)
    await button("添加到布局").click()
    await page.setViewportSize({ width: 1366, height: 830 })
    const savedForm = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
    await button("应用布局").click()
    const response = await savedForm
    assert.ok(response.ok(), await response.text())
    const { document } = await response.json()
    assert.equal(document.components.length, 2)
    assert.deepEqual(document.components[1].form, {
        standalone: "form", keyField: "id", operations: ["insert"],
        fields: [{ field: "name", label: "客户姓名", input: "textarea", required: true }, { field: "status", input: "text" }],
    })
    await page.reload()
    const field = page.getByRole("region", { name: "新增 · 记录表" }).getByRole("textbox", { name: "客户姓名" })
    await field.fill("只填写不提交")
    assert.equal(await field.evaluate(el => el.required && el.tagName === "TEXTAREA"), true)
    assert.deepEqual(writes, [])
    assert.ok(reads.length && reads.every(id => id === "table"))
}
