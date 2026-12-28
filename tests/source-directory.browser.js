import assert from "node:assert/strict"

export default async function sourceDirectory(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const button = name => page.getByRole("button", { name, exact: true })
    let release
    const waiting = new Promise(resolve => { release = resolve })
    let state = "empty"
    const duplicate = { ...source, id: "second-source" }
    const apiSources = ["rest", "graphql"].map(engine => ({ ...source, id: engine, name: engine + " route", engine }))
    await page.route("**/api/datasources", async route => {
        await waiting
        if (state === "offline") return route.abort()
        return route.fulfill({ json: state === "empty" ? [] : [source, duplicate, ...(state === "api" ? apiSources : [])] })
    })
    const schemas = []
    page.on("request", request => {
        if (request.url().endsWith("/schema")) schemas.push(request.url())
    })
    await page.goto(origin + "/community?section=sources")
    await page.getByText("正在读取数据源…").waitFor()
    assert.ok(await button("添加数据源").isDisabled())
    release()
    await page.getByText("还没有数据源").waitFor()
    assert.equal(await button("添加数据源").count(), 1)
    assert.equal(await button("刷新列表").count(), 0)
    await button("添加数据源").click()
    await page.getByRole("dialog", { name: "添加数据源" }).waitFor()
    state = "offline"
    await page.reload()
    await page.getByText("读取失败，请重试。", { exact: false }).waitFor()
    assert.ok(!await page.getByText("还没有数据源").isVisible())
    state = "ready"
    await button("重试").click()
    const rows = page.getByRole("list", { name: "已连接的数据源" }).getByRole("listitem")
    const first = rows.filter({ hasText: "[" + source.id.slice(0, 8) + "]" })
    await first.waitFor()
    assert.equal(await rows.count(), 2)
    await page.getByRole("searchbox", { name: "搜索数据源" }).fill("[second-")
    assert.equal(await rows.count(), 1)
    await page.getByRole("searchbox", { name: "搜索数据源" }).clear()
    state = "api"
    await button("刷新列表").click()
    await rows.getByText("graphql route").waitFor()
    const filter = page.getByLabel("筛选数据源类型")
    for (const engine of ["rest", "graphql"]) {
        await filter.selectOption(engine)
        assert.equal(await rows.count(), 1)
        assert.ok(await rows.getByText(engine + " route").isVisible())
        assert.equal(await rows.getByRole("button", { name: /AI 分析与补全/ }).count(), 0)
        assert.equal(await rows.getByRole("button", { name: "查看接口" }).count(), 1)
    }
    await filter.selectOption("")
    const fail = route => route.abort()
    await page.route("**/api/workspaces", fail)
    await button("刷新列表").click()
    const error = page.getByText("无法获取关联工作台，请刷新列表重试。")
    await error.waitFor()
    assert.equal(await rows.getByText("未关联").count(), 0)
    await page.unroute("**/api/workspaces", fail)
    await button("刷新列表").click()
    await error.waitFor({ state: "hidden" })
    assert.deepEqual(schemas, [])
    await first.getByRole("button", { name: "查看结构" }).click()
    await page.getByLabel("搜索表或视图").waitFor()
    assert.deepEqual(schemas, [origin + "/api/datasources/" + source.id + "/schema"])
}
