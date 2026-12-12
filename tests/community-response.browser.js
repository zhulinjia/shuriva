import assert from "node:assert/strict"

export default async function communityResponse(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const malformed = (route) => route.fulfill({ json: {} })
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("**/api/auth/session", malformed)
    await page.goto(origin)
    await page.getByRole("heading", { name: "无法连接 Shuriva 服务" }).waitFor()
    await page.unroute("**/api/auth/session", malformed)
    await button("重试").click()
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("heading", { name: "我的工作台" }).waitFor()

    await page.route("**/api/settings/ai/providers", malformed)
    await button("设置").click()
    await page.getByText("服务端返回了无效的模型提供商目录。").waitFor()
    await page.unroute("**/api/settings/ai/providers", malformed)
    await button("重新读取").click()
    await page.getByLabel("API 模型 ID", { exact: true }).first().waitFor()

    await page.route("**/api/datasources/*/schema", malformed)
    await button("数据源").click()
    await button("查看结构").click()
    await page.getByText("读取结构失败，请检查数据源连接和读取权限。", { exact: false }).waitFor()
    await page.unroute("**/api/datasources/*/schema", malformed)
    await button("重试").click()
    await button("添加关系").waitFor()

    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const document = {
        version: 2, title: "协议错误恢复测试",
        queries: [{ id: "q", datasourceId: source.id, table: "records", fields: ["name"], limit: 1 }],
        components: [{ id: "t", type: "table", title: "记录列表", queryId: "q" }],
    }
    await button("创建工作台").click()
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("列出业务记录")
    await button("选择数据源").click()
    await page.getByLabel("选择 " + source.name).check()
    await button("确认选择").click()
    await page.route("**/api/ai/generate", (route) => route.fulfill({ json: { document } }))
    await button("开始构建工作台").click()
    // The server committed the resource, but the proxy replaced its successful response.
    const loseResult = async (route) => {
        const response = await route.fetch()
        assert.equal(response.status(), 201)
        await malformed(route)
    }
    await page.route("**/api/workspaces", loseResult)
    await button("保存工作台").click()
    await page.getByText("保存失败，草稿已保留，请重试。").waitFor()
    await page.unroute("**/api/workspaces", loseResult)
    await button("保存工作台").click()
    await button("展开 AI").waitFor()
    const stored = (await (await page.request.get(origin + "/api/workspaces")).json()).filter((item) => item.document.title === document.title)
    assert.equal(stored.length, 1)
    await page.route("**/api/workspaces/" + stored[0].id, malformed)
    await page.reload()
    await page.getByText("工作台不存在、版本不受支持或读取失败。").waitFor()
    await page.unroute("**/api/workspaces/" + stored[0].id, malformed)
    await button("重试").click()
    await page.getByRole("heading", { name: "记录列表" }).waitFor()
    assert.deepEqual(errors, [])
}
