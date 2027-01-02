import assert from "node:assert/strict"

// Only the model is scripted. The app validates the repeated failures and
// the replacement proposal, then previews and filters actual SQLite rows.
export default async function repeatedRepair(page, origin) {
    page.setDefaultTimeout(20_000)
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const workspace = origin + "/api/workspaces"
    const assistant = origin + "/api/assistant/turns"
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const field = name => page.getByLabel(name, { exact: true })
    const errors = []
    const writes = []
    const turns = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === assistant) turns.push(request.postDataJSON())
        if (request.url() === workspace && request.method() === "POST") writes.push(request.postDataJSON())
    })
    async function send(input, text) {
        await input.fill(text)
        const pending = page.waitForResponse(assistant)
        await input.press("Enter")
        const response = await pending
        const reply = await response.json()
        assert.ok(response.ok(), reply.code)
        assert.ok(!reply.blocks.some(block => block.blocked))
        const drafts = reply.blocks.filter(block => block.kind === "draft")
        assert.equal(drafts.length, 1, JSON.stringify(reply.blocks))
        return { reply, draft: drafts[0] }
    }
    async function filter(url, expected) {
        const pending = page.waitForResponse(r => r.url() === url && r.request().headers()["x-shuriva-page-info"] === "1")
        await button("应用筛选").click()
        const response = await pending
        assert.ok(response.ok())
        assert.deepEqual((await response.json()).rows.map(r => r.reference), expected)
        await page.getByRole("cell", { name: expected[0], exact: true }).waitFor()
        await page.waitForFunction(size => document.querySelectorAll("table tbody tr").length === size, expected.length)
        assert.deepEqual(await page.getByRole("cell", { name: /^SO-\d+$/ }).allTextContents(), expected)
    }

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await field("选择 验收测试库").check()
    await button("确认选择").click()
    const create = page.getByRole("textbox", { name: "描述你想完成的业务任务", exact: true })
    const { reply, draft } = await send(create, "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。")
    assert.equal(draft.mode, "create")
    const response = await page.request.get(origin + "/api/assistant/traces/" + reply.traceId)
    assert.ok(response.ok())
    const trace = await response.json()
    const events = trace.events.map(e => e.event)
    const rejected = events.filter(e => e.kind === "rejection" && e.code === "invalid_binding")
    assert.ok(rejected.length >= 2)
    for (const failure of rejected) assert.deepEqual(failure.path, ["components", 0, "controls", 0, "field"])
    assert.ok(events.some(e => e.kind === "decision" && e.detail === "same_failure"))
    const retries = events.filter(e => e.kind === "decision" && e.reason === "retry" && e.tool === "propose_workspace")
    assert.equal(retries.length, 1)
    assert.equal(retries[0].issue, "control_field")
    const retry = events.indexOf(retries[0])
    assert.ok(retry > events.lastIndexOf(rejected.at(-1)))
    const recovery = events.slice(retry).filter(e => e.kind === "tool" && e.code === "ok")
    assert.deepEqual(recovery.map(e => e.tool), ["update_task_progress", "propose_workspace"])
    assert.equal(trace.outcome, "partial")
    assert.equal(trace.delivery, "draft")
    assert.equal(trace.repair, "accepted")
    const table = draft.document.components[0]
    assert.equal(table.title, "按状态核对的订单")
    assert.deepEqual(table.controls.map(c => c.field), ["status"])
    assert.ok(!reply.feedback.partial)
    assert.deepEqual(reply.feedback.taskProgress.items.map(i => i.status), ["needs_input"])
    assert.doesNotMatch(JSON.stringify(reply), /wrong_reference/)
    const progress = page.getByRole("region", { name: "需求进度" })
    await progress.getByText("待处理 1 项").waitFor()
    await progress.getByText("订单号搜索未绑定到有效字段。").waitFor()
    await progress.getByText("请确认订单号对应的列。").waitFor()
    await page.getByText("已生成工作台草稿，尚未保存。", { exact: true }).waitFor()
    await page.getByRole("cell", { name: "SO-01", exact: true }).waitFor()
    assert.equal(await field("搜索订单号").count(), 0)
    await field("订单状态").fill("paid")
    await filter(workspace + "/preview", ["SO-11", "SO-12", "SO-13"])
    assert.deepEqual(writes, [])
    assert.equal(turns.length, 1)

    await button("补充信息").click()
    const input = page.getByRole("textbox", { name: "描述工作台需求", exact: true })
    const prefix = await input.inputValue()
    assert.match(prefix, /第 1 项/)
    const saving = page.waitForResponse(r => r.url() === workspace && r.request().method() === "POST")
    const next = await send(input, prefix + "订单号对应 reference，请继续完善。")
    assert.equal(next.draft.mode, "edit")
    assert.equal(turns[1].conversationId, turns[0].conversationId)
    assert.equal(turns[1].dialogueRef, reply.dialogueRef)
    assert.equal(turns[1].editor.kind, "newDraft")
    assert.deepEqual(next.draft.document.queries, draft.document.queries)
    const updated = next.draft.document.components[0]
    assert.equal(updated.title, table.title)
    assert.deepEqual(updated.controls[0], table.controls[0])
    assert.equal(updated.controls[1].field, "reference")
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    await review.waitFor()
    assert.deepEqual(writes, [])
    await review.getByRole("button", { name: "确认并保存" }).click()
    const saved = await (await saving).json()
    assert.deepEqual(saved.document, next.draft.document)
    await page.waitForURL(origin + "/community?workspace=" + saved.id)
    assert.deepEqual(next.reply.feedback.taskProgress.items, [])
    assert.equal(await button("补充信息").count(), 0)
    await field("订单状态").fill("paid")
    await field("搜索订单号").fill("12")
    await filter(workspace + "/" + saved.id + "/query", ["SO-12"])
    assert.equal(turns.length, 2)
    assert.equal(writes.length, 1)
    assert.deepEqual(errors, [])
}
