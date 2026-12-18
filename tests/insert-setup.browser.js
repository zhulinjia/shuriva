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
        version: 2, title: "名单", queries: [{ id: "q", datasourceId: db.id, table: "records", fields: ["id", "name", "status"] }],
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
    await page.getByRole("menuitem", { name: "添加独立表单" }).click()
    const dialog = page.getByRole("dialog", { name: "选择新增字段" })
    await dialog.getByRole("checkbox", { name: "姓名", exact: true }).check()
    await dialog.getByLabel("姓名必填").check()
    await dialog.getByLabel("姓名输入方式").selectOption("textarea")
    await button("添加到布局").click()
    const savedForm = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
    await button("应用布局").click()
    const response = await savedForm
    assert.ok(response.ok(), await response.text())
    const { document } = await response.json()
    assert.deepEqual(document.components[1].form, {
        standalone: "form", keyField: "id", operations: ["insert"],
        fields: [{ field: "name", label: "姓名", input: "textarea", required: true }],
    })
    const field = page.getByRole("region", { name: "新增 · 记录表" }).getByRole("textbox", { name: "姓名" })
    await field.fill("只填写不提交")
    assert.equal(await field.evaluate(el => el.required && el.tagName === "TEXTAREA"), true)
    assert.deepEqual(writes, [])
    assert.ok(reads.length && reads.every(id => id === "table"))
}
