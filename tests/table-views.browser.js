import { openTable } from "./fixtures/table-page.js"
import assert from "node:assert/strict"

export default async function tableViews(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const endpoint = origin + "/api/workspaces"
    const saved = await page.request.post(endpoint, {
        headers,
        data: {
            version: 2, title: "视图验收",
            queries: [{
                id: "records",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                limit: 1,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            }],
            components: [{ id: "list", type: "table", title: "记录列表", queryId: "records", columns: [
                { field: "name", label: "姓名" }, { field: "status", label: "状态", format: "badge" },
            ] }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id, document } = await saved.json()
    const errors = []
    const writes = []
    const put = (request) => request.url() === endpoint + "/" + id && request.method() === "PUT"
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (put(request) || request.url().endsWith("/api/assistant/turns")) writes.push(request.method())
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const cell = (name) => page.getByRole("cell", { name, exact: true })
    const header = page.getByRole("columnheader", { name: "状态", exact: true })
    const search = page.getByRole("searchbox", { name: "搜索表格" })
    const viewsButton = page.getByRole("button", { name: /（表格视图）$/ })
    const open = () => viewsButton.click()
    async function commit(action) {
        const pending = page.waitForResponse((response) => put(response.request()))
        await button(action).click()
        const response = await pending
        assert.equal(response.status(), 200, await response.text())
        const current = (await response.json()).document
        assert.deepEqual(current.queries, document.queries)
        assert.deepEqual(current.components[0].columns, document.components[0].columns)
        return current.components[0].views ?? []
    }
    await page.goto(origin + "/community?workspace=" + id)
    await cell("Alpha").waitFor()
    await button("列设置").click()
    const sheet = page.getByRole("dialog", { name: "列设置" })
    await sheet.getByRole("checkbox", { name: "显示列 状态" }).click()
    await sheet.getByRole("button", { name: "完成", exact: true }).click()
    await sheet.waitFor({ state: "hidden" })
    await search.fill("Gamma")
    await search.press("Enter")
    await cell("Gamma").waitFor()
    assert.equal(await viewsButton.innerText(), "保存视图")
    await open()
    assert.equal(await button("切换到 默认视图").count(), 0)
    await button("保存视图").click()
    await page.getByRole("alert").filter({ hasText: "请输入视图名称" }).waitFor()
    await page.getByLabel("视图名称").fill("优先处理")
    const views = await commit("保存视图")
    assert.equal(views.length, 1)
    assert.equal(views[0].options.search.value, "Gamma")
    assert.equal(views[0].columns.find((item) => item.field === "status").hidden, true)
    assert.doesNotMatch(JSON.stringify(views[0].columns), /badge|姓名|状态/)
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /Gamma|优先处理/)

    // The default stays independent from the saved view and the previous browser's column preferences.
    await page.reload()
    await cell("Alpha").waitFor()
    await button("列设置").click()
    await sheet.getByRole("button", { name: "恢复默认" }).click()
    await sheet.getByRole("button", { name: "完成", exact: true }).click()
    await sheet.waitFor({ state: "hidden" })
    await header.waitFor()
    assert.equal(await viewsButton.innerText(), "切换视图")
    await open()
    await button("切换到 优先处理").click()
    await cell("Gamma").waitFor()
    assert.equal(await header.count(), 0)
    await open()
    await button("切换到 默认视图").click()
    await cell("Alpha").waitFor()
    await header.waitFor()
    assert.deepEqual(writes, ["PUT"])

    await search.fill("Beta")
    await search.press("Enter")
    await cell("Beta").waitFor()
    await open()
    await button("更新视图 优先处理").click()
    const updated = await commit("确认更新")
    assert.equal(updated[0].options.search.value, "Beta")
    await page.reload()
    await cell("Alpha").waitFor()
    await open()
    await button("切换到 优先处理").click()
    await cell("Beta").waitFor()
    await header.waitFor()
    await open()
    await button("删除视图 优先处理").click()
    assert.deepEqual(await commit("确认删除"), [])
    await cell("Alpha").waitFor()
    assert.deepEqual(writes, ["PUT", "PUT", "PUT"])
    assert.deepEqual(errors, [])

    // Two identically laid out views have separate transient overrides.
    const other = await openTable(page, origin, {
        views: ["A", "B"].map((name) => ({ name, columns: ["id", "name", "status"].map((field, order) => ({ field, order })) })),
    })
    await open()
    await button("切换到 A").click()
    await button("列设置").click()
    await sheet.getByRole("checkbox", { name: "显示列 status" }).click()
    await sheet.getByRole("button", { name: "完成", exact: true }).click()
    await sheet.waitFor({ state: "hidden" })
    const status = page.getByRole("columnheader", { name: "status", exact: true })
    assert.equal(await status.count(), 0)
    await open()
    await button("切换到 B").click()
    await status.waitFor()
    assert.deepEqual(other.writes, [])
    assert.deepEqual(other.errors, [])
}
