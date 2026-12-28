import assert from "node:assert/strict"

export default async function fieldInspection(page, origin) {
    page.setDefaultTimeout(20_000)
    const headers = { origin, "x-shuriva-request": "1" }
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const button = (name, scope = page) => scope.getByRole("button", { name, exact: true })
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const workspace = await post("/api/workspaces", {
        version: 2, title: "订单管理",
        queries: [{ id: "q", operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "orders",
            fields: ["id", "reference", "status"], sql: "SELECT id, reference, status FROM orders ORDER BY id", identity: "id" }],
        components: [
            { type: "table", id: "list", title: "订单列表", queryId: "q",
                columns: [{ field: "reference", label: "订单号" }, { field: "status", label: "订单状态" }] },
            { type: "table", id: "other", title: "对照表", queryId: "q" },
        ],
    })
    const endpoint = origin + "/api/workspaces/" + workspace.id
    const region = name => page.getByRole("region", { name, exact: true })
    const list = region("订单列表")
    const cell = (name, scope = list) => scope.getByRole("cell", { name, exact: true })
    async function openOrderFields() {
        await page.goto(origin + "/community")
        await button("数据源").click()
        await button("查看结构", page.locator("li").filter({ hasText: "验收测试库" })).click()
        await page.locator("main aside").getByRole("button", { name: /^orders\b/ }).click()
    }
    async function revokeStatus() {
        await openOrderFields()
        await page.getByRole("tab", { name: "权限与分析" }).click()
        const checkbox = page.getByRole("checkbox", { name: "status AI 取值", exact: true })
        assert.ok(await checkbox.isChecked())
        await checkbox.uncheck()
        const [response] = await Promise.all([
            page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
            button("保存更改").click(),
        ])
        assert.ok(response.ok(), await response.text())
        const table = (await response.json()).access.tables.find(t => t.name === "orders")
        assert.ok(table.columns.every(c => !c.allowAiValues))
        assert.equal(table.columns.find(c => c.name === "status").permissionOrigin, "user")
    }
    async function ask(instruction) {
        await page.goto(origin + "/community?workspace=" + workspace.id)
        await cell("SO-01").waitFor()
        await button("交给 AI 修改：订单列表").click()
        await button("仅限此组件").click()
        await page.getByLabel("描述工作台需求").fill(instruction)
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === origin + "/api/assistant/turns", { timeout: 45_000 }),
            button("发送").click(),
        ])
        assert.equal(response.request().postDataJSON().editor.targetComponentId, "list")
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await openOrderFields()
    await page.getByRole("tab", { name: "字段结构" }).click()
    await button("AI 分析与补全本表").click()
    await page.getByRole("status").filter({ hasText: /已分析 5 个字段.*自动开放取值 1 个/ }).waitFor()
    const analyzed = await (await page.request.get(origin + "/api/datasources/" + source.id + "/schema")).json()
    assert.equal(analyzed.dictionaries, undefined)
    const orders = analyzed.preferences.access.tables.find(t => t.name === "orders")
    assert.deepEqual(orders.columns.filter(c => c.allowAiValues), [
        { name: "status", permissionOrigin: "auto", allowAiValues: true },
    ])
    const result = await ask("把订单状态显示为中文，不同状态使用不同颜色")
    const draft = result.blocks.find(b => b.kind === "draft")
    assert.equal(draft?.mode, "edit")
    assert.deepEqual(draft.document.queries, workspace.document.queries)
    assert.deepEqual(draft.document.components[1], workspace.document.components[1])
    const [reference, status] = draft.document.components[0].columns
    assert.deepEqual(reference, workspace.document.components[0].columns[0])
    assert.equal(status.label, "订单状态")
    assert.deepEqual([...status.dictionary].sort((a, b) => a.value.localeCompare(b.value)), [
        { value: "fulfilled", label: "已完成", color: "green" }, { value: "pending", label: "待处理", color: "orange" },
    ])
    assert.ok(!result.blocks.some(block => "ruleProposal" in block))
    await button("确认并保存").waitFor()
    assert.deepEqual((await (await page.request.get(endpoint)).json()).document, workspace.document)
    await button("确认并保存").click()
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await cell("已完成").first().waitFor()
    assert.equal(await cell("待处理").count(), 10)
    assert.equal(await cell("已完成").count(), 3)
    assert.equal(await cell("pending", region("对照表")).count(), 10)
    const color = label => list.getByText(label, { exact: true }).first().evaluate(el => getComputedStyle(el).backgroundColor)
    assert.notEqual(await color("已完成"), await color("待处理"))
    await button("高级筛选", list).click()
    const dialog = page.getByRole("dialog", { name: "高级筛选" })
    await dialog.getByLabel("筛选字段").selectOption("status")
    await dialog.getByLabel("筛选方式").selectOption("in")
    const raw = dialog.getByRole("textbox", { name: "筛选原值" })
    await raw.pressSequentially("pending_review")
    assert.equal(await raw.inputValue(), "pending_review")
    await raw.clear()
    await dialog.getByRole("checkbox", { name: "已完成" }).click()
    const [read] = await Promise.all([
        page.waitForRequest(r => r.url() === endpoint + "/query" && r.postDataJSON().params?.table?.where),
        button("应用条件").click(),
    ])
    assert.deepEqual(read.postDataJSON().params.table.where.groups[0].rules[0].values, ["fulfilled"])
    await cell("SO-01").waitFor({ state: "hidden" })
    await cell("SO-11").waitFor()
    assert.equal(await button("审阅规则").count(), 0)
    const schema = await (await page.request.get(origin + "/api/datasources/" + source.id + "/schema")).json()
    assert.deepEqual(schema.preferences, analyzed.preferences)
    assert.deepEqual(schema.dictionaries, [{ table: "orders", field: "status", count: 2, disabled: false, reuse: "distinct_colors" }])
    await revokeStatus()
    const retried = await ask("重新核对订单状态")
    assert.ok(retried.blocks.some(b => b.text === "取值权限已关闭。"))
    assert.deepEqual((await (await page.request.get(endpoint)).json()).document, draft.document)
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
