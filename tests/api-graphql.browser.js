import assert from "node:assert/strict"

export default async function graphqlSource(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const calls = []
    page.on("request", request => {
        if (request.url().endsWith("/api/graphql")) calls.push(request.postDataJSON().mode)
        if (request.url().endsWith("/api/test") || request.url().startsWith("https://example.org")) calls.push(request.url())
    })
    const sdl = "type User { id: ID!, name: String! } type Query { users: [User!]! } " +
        "type Mutation { rename(id: ID!, name: String!): User! } type Subscription { changes: User }"
    await page.goto(origin + "/community?section=sources")
    const add = page.getByRole("dialog", { name: "添加数据源" })
    const button = (scope, name) => scope.getByRole("button", { name, exact: true })
    await button(page, "添加数据源").click()
    await add.getByRole("combobox", { name: "类型", exact: true }).selectOption("graphql")
    await add.getByLabel("数据源名称").fill("GraphQL 目录验收")
    await add.getByPlaceholder("https://example.com/graphql").fill("https://example.org/graphql")
    await button(add, "自动读取结构").click()
    await button(add, "确认读取结构").waitFor()
    await button(add, "取消导入").click()
    await button(add, "导入 SDL").click()
    await add.getByLabel("GraphQL SDL").fill(sdl)
    await button(add, "解析 SDL").click()
    await add.getByRole("checkbox", { name: "Query · users" }).check()
    await add.getByRole("checkbox", { name: "Mutation · rename" }).check()
    assert.equal(await add.getByRole("checkbox", { name: /changes/ }).count(), 0)
    await button(add, "加入草稿（2）").click()
    assert.equal(await add.getByLabel("字段名 1", { exact: true }).inputValue(), "id")
    await add.getByText(/返回数据和分页路径从 data\.users/).waitFor()
    await add.getByLabel("业务说明").fill("应可通过高级配置清空")
    await add.getByRole("combobox", { name: "记录标识" }).selectOption("id")
    await button(add, "编辑高级配置（JSON）").click()
    const json = add.getByLabel("接口 JSON")
    const definition = JSON.parse(await json.inputValue())
    assert.equal(definition.identity, "id")
    delete definition.identity
    delete definition.description
    await json.fill(JSON.stringify(definition))
    await button(add, "应用 JSON").click()
    assert.equal(await add.getByLabel("业务说明").inputValue(), "")
    assert.equal(await add.getByRole("combobox", { name: "记录标识" }).inputValue(), "")
    await add.getByLabel("启用接口").check()
    await add.getByLabel("允许 AI 发现").check()
    await add.getByLabel("选择接口").selectOption("1")
    assert.ok(await add.getByRole("combobox", { name: "用途" }).isDisabled())
    assert.equal(await add.getByLabel("允许自动读取").count(), 0)
    assert.equal(await add.getByText("测试并识别字段").count(), 0)
    await button(add, "保存数据源").click()
    const row = page.getByRole("listitem").filter({ hasText: "GraphQL 目录验收" })
    await button(row, "查看接口").click()
    const edit = page.getByRole("form", { name: "编辑接口" })
    await edit.getByLabel("选择接口").waitFor()
    assert.equal(await edit.getByLabel("选择接口").locator("option").count(), 2)
    assert.ok(await edit.getByLabel("启用接口").isChecked())
    assert.equal(await edit.getByLabel("业务说明").inputValue(), "")
    assert.equal(await edit.getByRole("combobox", { name: "记录标识" }).inputValue(), "")
    await button(edit, "导入 SDL").click()
    await edit.getByLabel("选择 SDL 文件").setInputFiles({
        name: "api.graphql", mimeType: "application/graphql", buffer: Buffer.from(sdl),
    })
    assert.ok(await edit.getByRole("checkbox", { name: /Query · users/ }).isDisabled())
    await button(edit, "取消导入").click()
    assert.deepEqual(calls, ["sdl", "sdl"])
}
