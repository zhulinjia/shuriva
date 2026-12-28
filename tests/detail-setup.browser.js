import assert from "node:assert/strict"

export default async function detailSetup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const workspace = await post("/api/workspaces", { version: 2, title: "详情设置",
        queries: [{
            id: "q",
            datasourceId: source.id,
            table: "records",
            fields: ["id", "name"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name FROM records",
            identity: "id",
        }],
        components: [{ id: "t", title: "名单", type: "table", queryId: "q" }] })
    const button = name => page.getByRole("button", { name, exact: true })
    const choose = name => page.getByRole("menuitem", { name, exact: true }).click()
    await page.goto(origin + "/community?workspace=" + workspace.id)
    await button("调整布局").click()
    await button("管理组件 名单").click()
    await choose("添加行详情")
    await page.getByLabel("name显示名").fill("姓名")
    await page.getByLabel("name分组").fill("联系信息")
    await button("预览布局").click()
    await page.getByRole("heading", { name: "联系信息" }).waitFor()
    await button("应用到布局").click()
    await button("应用布局").click()
    await page.getByText("已自动保存", { exact: true }).waitFor()
    for (const [id, expected, absent] of [[1, "Alpha", "Beta"], [2, "Beta", "Alpha"]]) {
        await button("查看详情：" + id).click()
        const drawer = page.getByRole("dialog").filter({ hasText: "联系信息" })
        await drawer.getByText("姓名", { exact: true }).waitFor()
        await drawer.getByText(expected, { exact: true }).waitFor()
        assert.equal(await drawer.getByText(absent, { exact: true }).count(), 0)
        await page.keyboard.press("Escape")
        await drawer.waitFor({ state: "hidden" })
    }
    await button("调整布局").click()
    await button("管理组件 记录详情").click()
    await choose("设置详情分组")
    assert.equal(await page.getByLabel("name显示名").inputValue(), "姓名")
}
