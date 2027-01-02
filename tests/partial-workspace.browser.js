import assert from "node:assert/strict"

export default async function partialWorkspace(page, origin) {
    page.setDefaultTimeout(20_000)
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const turns = []
    const writes = []
    const errors = []
    const workspace = origin + "/api/workspaces"
    const assistant = origin + "/api/assistant/turns"
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const byName = name => page.getByRole("textbox", { name, exact: true })
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === assistant) turns.push(request.postDataJSON())
        if (request.url() === workspace && request.method() === "POST") writes.push(request.postDataJSON())
    })
    async function send(field) {
        const pending = page.waitForResponse(assistant)
        await field.press("Enter")
        const response = await pending
        const reply = await response.json()
        assert.ok(response.ok(), reply.code)
        const draft = reply.blocks.find(block => block.kind === "draft")
        assert.ok(draft, JSON.stringify(reply.blocks))
        return { draft, reply }
    }

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库", { exact: true }).check()
    await button("确认选择").click()
    const initial = byName("描述你想完成的业务任务")
    await initial.fill("创建订单列表，支持按字段筛选，定时发送周报。")
    const { draft, reply } = await send(initial)
    assert.equal(draft.mode, "create")
    assert.equal(reply.feedback.taskProgress.items.length, 2)
    assert.ok(!reply.feedback.partial)
    const progress = page.getByRole("region", { name: "需求进度" })
    await progress.getByText("待处理 2 项").waitFor()
    await progress.getByText("还没有指定筛选字段。").waitFor()
    await progress.getByText("可以生成一个周报视图。").waitFor()
    await page.getByText("已生成工作台草稿，尚未保存。", { exact: true }).waitFor()
    await page.getByRole("cell", { name: "SO-01", exact: true }).waitFor()
    assert.deepEqual(writes, [])
    const input = byName("描述工作台需求")
    await button("采用替代方案").click()
    assert.match(await input.inputValue(), /采用.*第 2 项/)
    assert.doesNotMatch(await input.inputValue(), /周报/)
    await input.clear()
    await button("继续完善").click()
    assert.match(await input.inputValue(), /继续完善/)
    await input.clear()
    await button("补充信息").first().click()
    await input.fill(await input.inputValue() + "请按订单状态筛选。")
    await page.getByRole("button", { name: "跳过", exact: true }).last().click()
    assert.match(await input.inputValue(), /第 1 项.*订单状态.*\n.*跳过.*第 2 项/)
    assert.equal(turns.length, 1)

    // Delay the receipt to verify that only the saved snapshot replaces the active reminders.
    const receipt = Promise.withResolvers()
    await page.route(workspace, async route => {
        if (route.request().method() === "POST") await receipt.promise
        await route.continue()
    })
    const { draft: edited, reply: proposed } = await send(input)
    assert.equal(proposed.feedback.reviewEdit, true)
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    await review.getByText("任务记录").waitFor()
    await review.getByText(/发送周报 · 已跳过/).waitFor()
    assert.deepEqual(writes, [])
    await Promise.all([
        page.waitForRequest(r => r.url() === workspace && r.method() === "POST"),
        review.getByRole("button", { name: "确认并保存" }).click(),
    ])
    assert.equal(edited.mode, "edit")
    assert.deepEqual(edited.document.queries, draft.document.queries)
    assert.equal(turns[1].dialogueRef, reply.dialogueRef)
    assert.equal(turns[1].conversationId, turns[0].conversationId)
    assert.equal(turns[1].editor.kind, "newDraft")
    assert.ok(!JSON.stringify(turns[1]).includes("可以生成一个周报视图"))
    await progress.getByText("待处理 2 项").waitFor()
    const saving = page.waitForResponse(r => r.url() === workspace && r.request().method() === "POST")
    receipt.resolve()
    const response = await saving
    assert.equal(response.status(), 201)
    const saved = await response.json()
    assert.deepEqual(saved.document, edited.document)
    assert.equal(writes.length, 1)
    await page.waitForURL(origin + "/community?workspace=" + saved.id)
    const committed = page.getByRole("region", { name: "需求进度" }).filter({ hasText: "任务记录" })
    await committed.waitFor()
    await committed.getByText(/发送周报 · 已跳过/).waitFor()
    assert.equal(await button("采用替代方案").count(), 0)
    await page.getByLabel("订单状态", { exact: true }).fill("paid")
    await button("应用筛选").click()
    await page.getByRole("cell", { name: "SO-01", exact: true }).waitFor({ state: "hidden" })
    await page.getByRole("cell", { name: "SO-11", exact: true }).waitFor()
    assert.equal(turns.length, 2)

    // A partial edit needs review. Declining it preserves the previously committed workspace.
    await input.fill("还想按订单号筛选和定时提醒。")
    const pendingEdit = await send(input)
    assert.ok(pendingEdit.reply.feedback.reviewEdit)
    await review.getByText("待处理 1 项").waitFor()
    await review.getByText("没有定时提醒功能。").waitFor()
    await review.getByRole("button", { name: "保留当前草稿" }).click()
    await review.waitFor({ state: "detached" })
    await page.getByText("已取消本次修改，草稿保持不变。").waitFor()
    assert.deepEqual((await (await page.request.get(workspace + "/" + saved.id)).json()).document, saved.document)
    assert.equal(await page.getByText("没有定时提醒功能。").count(), 0)
    assert.deepEqual(errors, [])
}
