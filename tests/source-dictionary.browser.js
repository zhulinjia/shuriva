import assert from "node:assert/strict"

export default async function sourceDictionary(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const info = await (await page.request.get(origin + "/test-info")).json()
    const errors = []
    const calls = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().endsWith("/dictionary")) calls.push(request.postDataJSON())
    })
    const button = (name, scope = page) => scope.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const hold = Promise.withResolvers()
    await page.route("**/api/datasources/*/descriptions", async route => {
        if (route.request().postDataJSON().dictionaries) await hold.promise
        await route.continue()
    })
    await page.goto(origin + "/community?section=sources")
    await button("添加数据源").click()
    const automatic = dialog.getByRole("checkbox", { name: "AI 自动分析与补全" })
    assert.ok(await automatic.isChecked())
    assert.match(await automatic.getAttribute("aria-describedby"), /\S/)
    await dialog.getByText(/少量去重值/).waitFor()
    await dialog.getByLabel("名称", { exact: true }).fill("取值测试库")
    await dialog.getByLabel("服务器上的数据库文件路径").fill(info.paymentPath)
    await button("测试并添加").click()
    const row = page.getByRole("listitem").filter({ hasText: "取值测试库" })
    try {
        await row.getByText(/正在补全取值显示/).waitFor()
        // A long dictionary batch must not block opening the source or creating a workspace.
        await button("查看结构", row).click()
        await button("用此表提问").waitFor()
        assert.ok(await button("用此表提问").isEnabled())
    } finally {
        hold.resolve()
    }
    const open = () => button("state 2 个取值").click()
    const close = () => button("关闭", dialog).click()
    const write = async action => {
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url().endsWith("/dictionary") && r.request().postDataJSON().change),
            button(action, dialog).click(),
        ])
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await button("state 2 个取值").waitFor()
    assert.deepEqual(calls, [], "The schema page only needs counts")
    await open()
    await button("修改 PAID").click()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].change, undefined)
    const title = dialog.getByLabel("显示名称", { exact: true })
    const color = dialog.getByLabel("显示颜色", { exact: true })
    assert.equal(await title.inputValue(), "支付成功")
    assert.equal(await color.inputValue(), "green")
    await title.fill("已收款")
    let data = await write("保存")
    assert.deepEqual(data.entries.find(item => item.value === "PAID"),
        { value: "PAID", label: "已收款", color: "green", manualLabel: true })
    assert.equal(Object.hasOwn(calls.at(-1).change, "color"), false)
    await button("修改 FAILED").click()
    await color.selectOption("")
    data = await write("保存")
    assert.deepEqual(data.entries.find(item => item.value === "FAILED"),
        { value: "FAILED", label: "支付失败", manualColor: true })
    assert.equal(calls.at(-1).change.color, null)
    assert.equal(Object.hasOwn(calls.at(-1).change, "label"), false)
    await close()
    await button("AI 分析与补全本表").click()
    await page.getByRole("status").filter({ hasText: /保留原显示/ }).waitFor()
    await open()
    await button("修改 PAID").click()
    assert.equal(await title.inputValue(), "已收款")
    await button("取消", dialog).click()
    await button("修改 FAILED").click()
    assert.equal(await color.inputValue(), "")
    await page.setViewportSize({ width: 390, height: 720 })
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    data = await write("移除映射")
    assert.deepEqual(data.removed, ["FAILED"])
    await dialog.getByText("已移除 1 项").click()
    data = await write("恢复 AI 自动管理")
    assert.deepEqual(data.entries.find(item => item.value === "FAILED"), { value: "FAILED", label: "支付失败", color: "red" })
    data = await write("关闭此字段的取值显示")
    assert.equal(data.disabled, true)
    await button("启用此字段的取值显示").waitFor()
    assert.ok(await button("修改 PAID").isDisabled())
    data = await write("启用此字段的取值显示")
    assert.equal(data.disabled, false)
    await button("修改 PAID").click()
    data = await write("恢复 AI 自动管理")
    assert.deepEqual(data.entries.find(item => item.value === "PAID"), { value: "PAID", label: "支付成功", color: "green" })
    await close()
    await page.setViewportSize({ width: 1280, height: 800 })
    await confirmFromWorkspace(page, origin, calls, button)
    assert.deepEqual(errors, [])
}

async function confirmFromWorkspace(page, origin, calls, button) {
    const headers = { origin, "x-shuriva-request": "1" }
    const sources = await (await page.request.get(origin + "/api/datasources")).json()
    const source = sources.find(source => source.name === "取值测试库")
    const response = await page.request.post(origin + "/api/workspaces", { headers, data: {
        version: 3, title: "收款记录",
        queries: [{ id: "q", operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "payments",
            fields: ["payment_id", "state"], sql: "SELECT payment_id, state FROM payments", identity: "payment_id" }],
        components: [{ type: "table", id: "list", title: "收款列表", queryId: "q",
            columns: [{ field: "payment_id", label: "编号" }, { field: "state", label: "收款状态" }] }],
    } })
    assert.ok(response.ok(), await response.text())
    const workspace = await response.json()
    const before = calls.length
    async function ask() {
        await page.goto(origin + "/community?workspace=" + workspace.id)
        await page.getByRole("cell", { name: "PAID", exact: true }).first().waitFor()
        await button("交给 AI 修改：收款列表").click()
        await button("仅限此组件").click()
        await page.getByLabel("描述工作台需求").fill("以后这个数据源的收款状态，支付成功统一改叫已到账。")
        const [result] = await Promise.all([
            page.waitForResponse(r => r.url() === origin + "/api/assistant/turns", { timeout: 45_000 }),
            button("发送").click(),
        ])
        assert.ok(result.ok(), await result.text())
        assert.equal((await result.json()).feedback.dictionaryProposal.request.change.label, "已到账")
        const proposal = page.getByRole("region", { name: "确认修改数据源显示" })
        await proposal.getByText(/支付成功 → 已到账/).waitFor()
        assert.equal(calls.length, before, "The assistant proposal must not update the source automatically")
        return proposal
    }
    await button("取消", await ask()).click()
    await page.getByText("已取消，未修改数据源。").waitFor()
    const proposal = await ask()
    const [confirmed] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/dictionary") && r.request().postDataJSON().change),
        button("确认修改数据源", proposal).click(),
    ])
    assert.ok(confirmed.ok(), await confirmed.text())
    assert.equal(calls.length, before + 1)
    const { entries } = await confirmed.json()
    assert.deepEqual(entries.find(item => item.value === "PAID"),
        { value: "PAID", label: "已到账", color: "green", manualLabel: true })
    await page.getByText(/后续 AI 补全会保留你的修改/).waitFor()
    const saved = await (await page.request.get(origin + "/api/workspaces/" + workspace.id)).json()
    assert.deepEqual(saved.document, workspace.document)
}
