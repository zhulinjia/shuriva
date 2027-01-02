import assert from "node:assert/strict"

export default async function recordSetup(page, origin) {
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
            id: "q", datasourceId: db.id, table: "records", fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 }, sql: "SELECT id, name, status FROM records ORDER BY id", identity: "id",
        }],
        components: [{ type: "table", id: "t", title: "客户", queryId: "q", columns: [{ field: "name", label: "姓名" }] }],
    })
    const url = origin + "/api/workspaces/" + saved.id
    const attempts = []
    const saves = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().startsWith(origin + "/api/database/")) attempts.push(request.url())
        if (request.url() === url && request.method() === "PUT") saves.push(request.postDataJSON())
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const layout = page.getByRole("dialog", { name: /调整布局/ })
    const setup = page.getByRole("dialog", { name: "设置记录操作" })
    const entry = setup.getByLabel("编辑入口")
    const insert = setup.getByRole("checkbox", { name: "在工具栏显示新增记录" })
    const name = setup.getByRole("checkbox", { name: "姓名", exact: true })
    async function open() {
        await page.getByRole("cell", { name: "Alpha" }).waitFor()
        await button("调整布局").click()
        await button("管理组件 客户").click()
        await page.getByRole("menuitem", { name: "设置记录操作" }).click()
        await entry.waitFor()
    }
    async function commit() {
        await setup.getByRole("button", { name: "应用到布局" }).click()
        await setup.waitFor({ state: "hidden" })
        const response = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await button("应用布局").click()
        const result = await response
        assert.ok(result.ok(), await result.text())
        await layout.waitFor({ state: "hidden" })
        await page.getByText("已自动保存", { exact: true }).waitFor()
        const { document } = await result.json()
        assert.deepEqual(document.queries, saved.document.queries)
        assert.equal(document.components.length, 1)
        return document.components[0].form
    }
    await page.goto(origin + "/community?workspace=" + saved.id)
    await open()
    assert.equal(await entry.inputValue(), "row")
    assert.equal(await insert.isChecked(), false)
    assert.equal(await setup.getByRole("checkbox", { name: "id", exact: true }).count(), 0)
    await button("应用到布局").click()
    await setup.getByRole("alert").waitFor()
    await name.check()
    await button("应用到布局").click()
    await setup.waitFor({ state: "hidden" })
    await layout.getByRole("button", { name: "取消" }).click()
    await layout.waitFor({ state: "hidden" })
    assert.deepEqual(saves, [])
    await open()
    assert.equal(await name.isChecked(), false)
    await name.check()
    await setup.getByLabel("name标签").fill(" 客户姓名 ")
    await page.setViewportSize({ width: 390, height: 800 })
    assert.equal(await setup.evaluate(element => element.scrollWidth <= element.clientWidth), true)
    const row = await commit()
    assert.deepEqual(row, { keyField: "id", operations: ["update"], updateEntry: "row",
        fields: [{ field: "name", label: "客户姓名", input: "text" }] })
    await page.setViewportSize({ width: 1366, height: 830 })
    await page.reload()
    await button("编辑此条记录").first().waitFor()
    assert.equal(await button("编辑记录").count(), 0)
    await open()
    assert.equal(await name.isChecked(), true)
    assert.equal(await setup.getByLabel("name标签").inputValue(), "客户姓名")
    await insert.check()
    await entry.selectOption("both")
    await setup.getByText(/新增和编辑共用/).waitFor()
    await setup.getByText(/提交批量修改/).waitFor()
    const both = await commit()
    assert.deepEqual(both, { ...row, operations: ["update", "insert"], updateEntry: "both" })
    await button("新增记录").waitFor()
    await button("编辑记录").waitFor()
    await open()
    await entry.selectOption("")
    await insert.uncheck()
    assert.equal(await commit(), undefined)
    await page.reload()
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    for (const label of ["编辑此条记录", "编辑记录", "新增记录"]) assert.equal(await button(label).count(), 0)
    assert.equal(saves.length, 3)
    assert.deepEqual(attempts, [])
    assert.deepEqual(errors, [])
}
