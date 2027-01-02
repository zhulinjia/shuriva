import assert from "node:assert/strict"

const button = (root, name) => root.getByRole("button", { name, exact: true })
const textbox = (root, name) => root.getByRole("textbox", { name, exact: true })

async function login(page, origin) {
    const response = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(response.ok())
}

async function submit(page, endpoint, action) {
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST"), action(),
    ])
    const body = await response.json()
    assert.ok(response.ok(), body.code)
    return { body, input: response.request().postDataJSON() }
}

async function createDraft(page, origin, instruction) {
    await login(page, origin)
    await page.goto(origin + "/community?workspace=new")
    await button(page, "选择数据源").click()
    await page.getByLabel("选择 验收测试库", { exact: true }).check()
    await button(page, "确认选择").click()
    const initial = textbox(page, "描述你想完成的业务任务")
    await initial.fill(instruction)
    const { body } = await submit(page, origin + "/api/assistant/turns", () => initial.press("Enter"))
    assert.deepEqual(body.feedback.taskProgress.items.map(item => item.id), ["field", "weekly"])
    assert.ok(body.feedback.taskReceipt)
    await page.getByRole("cell", { name: "SO-01", exact: true }).waitFor()
    return body
}

async function requestRename(page) {
    await button(page, "修改工作台标题").click()
    const title = textbox(page, "工作台标题")
    await title.fill("新订单工作台")
    await title.press("Enter")
    const dialog = page.getByRole("dialog", { name: "改名后仅保存工作台？" })
    await dialog.getByText(/不会保存本次制作进度/).waitFor()
    return dialog
}

async function createWorkspace(page, origin, instruction) {
    const body = await createDraft(page, origin, instruction)
    const dialog = await requestRename(page)
    await button(dialog, "保留原草稿").click()
    await dialog.waitFor({ state: "hidden" })
    const draft = body.blocks.find(b => b.kind === "draft")
    await page.getByRole("heading", { name: draft.document.title, exact: true }).first().waitFor()
    const saved = await submit(page, origin + "/api/workspaces", () => button(page, "保存工作台").click())
    assert.equal(saved.input.taskReceipt, body.feedback.taskReceipt)
    assert.deepEqual(saved.input.document, draft.document)
    assert.equal(saved.input.taskProgress, undefined)
    await page.waitForURL(origin + "/community?workspace=" + saved.body.id)
    return saved.body
}

async function saveRenamedDraft(page, origin) {
    const reply = await createDraft(page, origin, "创建订单列表，支持按字段筛选，定时发送周报。")
    const draft = reply.blocks.find(b => b.kind === "draft")
    const writes = []
    const endpoint = origin + "/api/workspaces"
    page.on("request", request => { if (request.url() === endpoint && request.method() === "POST") writes.push(request) })
    const dialog = await requestRename(page)
    assert.deepEqual(writes, [])
    const saved = await submit(page, endpoint, () => button(dialog, "改名并仅保存工作台").click())
    assert.equal(writes.length, 1)
    assert.ok(!Object.hasOwn(saved.input, "taskReceipt"))
    assert.deepEqual(saved.input.initialDocument, draft.document)
    assert.deepEqual(saved.body.document, { ...draft.document, title: "新订单工作台" })
    await page.waitForURL(origin + "/community?workspace=" + saved.body.id)
    const memory = await page.request.get(endpoint + "/" + saved.body.id + "/assistant-memory")
    assert.ok(memory.ok())
    assert.deepEqual((await memory.json()).tasks, [])
}

async function openMemory(view) {
    await view.getByRole("cell", { name: "SO-01", exact: true }).waitFor()
    if (await button(view, "展开 AI").isVisible()) await button(view, "展开 AI").click()
    await view.getByRole("button", { name: /^制作进度与规则/ }).click()
    await view.getByRole("dialog").waitFor()
}

async function resumeLastItem(view, origin) {
    const saved = await createWorkspace(view, origin, "创建订单列表，暂停订单筛选，跳过发送周报。")
    const workspace = origin + "/api/workspaces/" + saved.id
    const memory = workspace + "/assistant-memory"
    const dialog = view.getByRole("dialog")
    const turns = []
    view.on("request", request => { if (request.url() === origin + "/api/assistant/turns") turns.push(request.method()) })
    await view.reload()
    await openMemory(view)
    const before = await (await view.request.get(memory)).json()
    const [task] = before.tasks
    assert.equal(task.status, "active")
    assert.deepEqual(task.progress.items.map(item => item.status), ["paused", "skipped"])
    await dialog.getByText(/创建工作台 · 版本 \d+ · 制作中/).waitFor()
    await dialog.getByText(/订单筛选\s*已暂停/).waitFor()
    const resumed = await submit(view, memory, () => button(dialog, "恢复此项").click())
    assert.deepEqual(resumed.input, {
        action: "resumeItem", id: task.id, revision: task.revision, itemId: "field",
        workspaceRevision: before.workspaceRevision, memoryRevision: before.memoryRevision,
    })
    assert.equal(resumed.body.memoryRevision, before.memoryRevision + 1)
    assert.partialDeepStrictEqual(resumed.body.tasks[0], { id: task.id, status: "active", revision: task.revision + 1 })
    const [paused, skipped] = task.progress.items
    assert.deepEqual(resumed.body.tasks[0].progress.items, [{ ...paused, status: "pending" }, skipped])
    await dialog.getByText(/订单筛选\s*待处理/).waitFor()
    const stale = await view.request.post(memory, {
        headers: { origin, "x-shuriva-request": "1" }, data: resumed.input,
    })
    assert.equal(stale.status(), 409)
    await view.reload()
    await openMemory(view)
    await dialog.getByText(/订单筛选\s*待处理/).waitFor()
    assert.equal(await button(dialog, "恢复此项").count(), 0)
    assert.ok(await button(dialog, "继续完善").isEnabled())
    assert.deepEqual(await (await view.request.get(memory)).json(), resumed.body)
    assert.deepEqual((await (await view.request.get(workspace)).json()).document, saved.document)
    assert.deepEqual(turns, [])
}

export default async function savedMemory(page, origin) {
    const saved = await createWorkspace(page, origin, "创建订单列表，支持按字段筛选，定时发送周报。")
    const workspace = origin + "/api/workspaces/" + saved.id
    const memory = workspace + "/assistant-memory"
    const turns = origin + "/api/assistant/turns"
    // A different browser session has none of the creator's local storage,
    // signed conversation or unsaved editor state.
    const context = await page.context().browser().newContext()
    try {
        const view = await context.newPage()
        const errors = []
        const conversations = new Set()
        let sent = 0
        view.on("pageerror", error => errors.push(error.message))
        view.on("request", request => { if (request.url() === turns) sent++ })
        await login(view, origin)
        await view.goto(origin + "/community?workspace=" + saved.id)
        const dialog = view.getByRole("dialog")
        const editor = textbox(view, "描述工作台需求")
        const open = () => openMemory(view)
        async function change(name) {
            return submit(view, memory, () => button(view, name).click())
        }
        async function readMemory() {
            const response = await view.request.get(memory)
            assert.ok(response.ok())
            return response.json()
        }
        async function verifyRules(text) {
            if (await dialog.isVisible()) await view.keyboard.press("Escape")
            await dialog.waitFor({ state: "hidden" })
            if (conversations.size) await button(view, "新对话").click()
            await editor.fill("核对当前工作台规则")
            const { body, input } = await submit(view, turns, () => editor.press("Enter"))
            assert.equal(input.editor.workspaceId, saved.id)
            assert.equal(input.dialogueRef, undefined)
            assert.equal(input.resumeTask, undefined)
            assert.ok(!conversations.has(input.conversationId))
            conversations.add(input.conversationId)
            assert.doesNotMatch(JSON.stringify(input), /结算口径|仅统计已付款订单|仅统计已结算订单|按付款日统计销售额|列表汇总|按下单日汇总销售额/)
            assert.equal(body.blocks[0].text, text)
            await view.getByText(text, { exact: true }).waitFor()
        }

        await open()
        await dialog.getByText(/订单筛选/).waitFor()
        await dialog.getByText(/发送周报/).waitFor()
        const initial = await readMemory()
        assert.equal(initial.tasks.length, 1)
        const [task] = initial.tasks
        assert.equal(task.status, "active")
        assert.deepEqual(task.progress.items.map(item => item.id), ["field", "weekly"])
        const paused = await change("暂停制作")
        await button(dialog, "恢复制作").waitFor()
        // Simulate another tab holding the pre-pause revisions.
        const stale = await view.request.post(memory, {
            headers: { origin, "x-shuriva-request": "1" }, data: { ...paused.input, state: "cancel" },
        })
        assert.equal(stale.status(), 409)
        assert.partialDeepStrictEqual((await readMemory()).tasks[0], { id: task.id, status: "paused" })
        await view.reload()
        await open()
        await change("恢复制作")
        const resumed = await readMemory()
        assert.partialDeepStrictEqual(resumed.tasks[0], { id: task.id, status: "active" })
        await button(dialog, "继续完善").click()
        await dialog.waitFor({ state: "hidden" })
        assert.equal(await editor.inputValue(), "继续完善所选制作任务，保留已有修改。")
        assert.equal(sent, 0)
        const followUp = await submit(view, turns, () => editor.press("Enter"))
        assert.deepEqual(followUp.input.resumeTask, {
            id: task.id, revision: resumed.tasks[0].revision, memoryRevision: resumed.memoryRevision,
        })
        assert.equal(followUp.input.dialogueRef, undefined)
        assert.equal(followUp.input.taskProgress, undefined)
        assert.equal(followUp.body.blocks[0].text, "请指定订单筛选字段。")
        await view.getByText("请指定订单筛选字段。", { exact: true }).waitFor()
        await editor.fill("按订单状态，先核对筛选范围，不要修改工作台。")
        const clarification = await submit(view, turns, () => editor.press("Enter"))
        assert.deepEqual(clarification.input.resumeTask, followUp.input.resumeTask)
        assert.equal(clarification.input.conversationId, followUp.input.conversationId)
        assert.ok(followUp.body.dialogueRef)
        assert.equal(clarification.input.dialogueRef, followUp.body.dialogueRef)
        assert.equal(clarification.body.blocks[0].text, "筛选字段为订单状态。")
        await view.getByText("筛选字段为订单状态。", { exact: true }).waitFor()
        assert.deepEqual((await readMemory()).tasks, resumed.tasks)
        await button(view, "新对话").click()

        await open()
        await button(dialog, "新增规则").click()
        await textbox(dialog, "规则标题").fill("结算口径")
        await textbox(dialog, "业务规则").fill("仅统计已付款订单")
        assert.deepEqual((await readMemory()).rules, [])
        await change("确认保存规则")
        await dialog.getByText("结算口径", { exact: true }).waitFor()
        await view.reload()
        await open()
        await verifyRules("结算口径，仅统计已付款订单")

        await open()
        await button(dialog, "修改").click()
        await textbox(dialog, "业务规则").fill("仅统计已结算订单")
        await change("确认保存规则")
        await dialog.getByText("仅统计已结算订单", { exact: true }).waitFor()
        await change("停用")
        await button(dialog, "启用").waitFor()
        await verifyRules("没有已启用的规则。")
        await open()
        await change("启用")
        await button(dialog, "停用").waitFor()
        await verifyRules("结算口径，仅统计已结算订单")

        await open()
        await button(dialog, "删除").click()
        await change("确认删除")
        await dialog.getByText("结算口径", { exact: true }).waitFor({ state: "hidden" })
        await change("取消制作")
        await view.reload()
        await open()
        const final = await readMemory()
        assert.deepEqual(final.rules, [])
        assert.partialDeepStrictEqual(final.tasks[0], { id: task.id, status: "cancelled" })
        assert.deepEqual(final.tasks[0].progress.items.map(item => item.id), ["field", "weekly"])
        assert.equal(await button(dialog, "继续完善").count(), 0)
        await verifyRules("没有已启用的规则。")

        await editor.fill("以后请按付款日统计销售额，列表按日期排序，金额显示两位小数。")
        const proposal = await submit(view, turns, () => editor.press("Enter"))
        assert.deepEqual(proposal.body.feedback.ruleProposals.map(p => p.rule), [
            { title: "统计日期", requirement: "按付款日统计销售额" },
            { title: "列表排序", requirement: "列表按日期排序", componentId: "list" },
            { title: "金额展示", requirement: "金额显示两位小数" },
        ])
        await view.getByText("有规则待确认", { exact: true }).waitFor()
        await open()
        await button(dialog, "查看提案").first().click()
        assert.equal(await textbox(dialog, "规则标题").inputValue(), "统计日期")
        assert.equal(await textbox(dialog, "业务规则").inputValue(), "按付款日统计销售额")
        assert.deepEqual((await readMemory()).rules, [])
        await change("确认保存规则")
        await dialog.getByText("AI 建议 · 金额展示", { exact: true }).waitFor()
        assert.deepEqual((await readMemory()).rules.map(rule => rule.title), ["统计日期"])
        await button(dialog, "忽略").last().click()
        await button(dialog, "查看提案").click()
        assert.equal(await textbox(dialog, "规则标题").inputValue(), "列表排序")
        assert.equal(await dialog.getByRole("combobox", { name: /适用范围/ }).inputValue(), "clist")
        await change("确认保存规则")
        await view.getByText("有规则待确认", { exact: true }).waitFor({ state: "hidden" })
        assert.deepEqual((await readMemory()).rules.map(rule => rule.title), ["统计日期", "列表排序"])
        await button(dialog, "删除").last().click()
        await change("确认删除")
        await dialog.getByText("列表排序", { exact: true }).waitFor({ state: "hidden" })
        await verifyRules("统计日期，按付款日统计销售额")

        await open()
        await button(dialog, "新增规则").click()
        await textbox(dialog, "规则标题").fill("列表汇总")
        await textbox(dialog, "业务规则").fill("按下单日汇总销售额")
        await dialog.getByRole("combobox", { name: /适用范围/ }).selectOption({ label: "组件 · 订单列表" })
        await dialog.getByRole("combobox", { name: /局部覆盖/ }).selectOption({ label: "统计日期" })
        const scoped = await change("确认保存规则")
        const globalRule = scoped.body.rules.find(rule => rule.title === "统计日期")
        assert.ok(globalRule)
        assert.partialDeepStrictEqual(scoped.body.rules.find(rule => rule.title === "列表汇总"), {
            componentId: "list", overrides: globalRule.id, status: "confirmed",
        })
        await dialog.getByText(/组件 · 订单列表 · 覆盖 统计日期 · 生效中/).waitFor()
        await verifyRules("统计日期，按付款日统计销售额。列表汇总，按下单日汇总销售额")

        await view.setViewportSize({ width: 375, height: 520 })
        await open()
        await dialog.getByText("列表汇总", { exact: true }).waitFor()
        const lastEdit = button(dialog, "修改").last()
        await lastEdit.scrollIntoViewIfNeeded()
        assert.ok(await dialog.evaluate(panel => panel.scrollTop > 0 && panel.scrollWidth <= panel.clientWidth + 1))
        await lastEdit.click()
        await button(dialog, "确认保存规则").click({ trial: true })
        await button(dialog, "取消").click()
        assert.equal(sent, 9)
        assert.deepEqual((await (await view.request.get(workspace)).json()).document, saved.document)
        const second = await page.context().browser().newPage()
        try {
            second.on("pageerror", error => errors.push(error.message))
            await resumeLastItem(second, origin)
            await saveRenamedDraft(second, origin)
        } finally {
            await second.close()
        }
        assert.equal((await (await view.request.get(origin + "/test-info")).json()).unexpectedRequests, 0)
        assert.deepEqual(errors, [])
    } finally {
        await context.close()
    }
}
