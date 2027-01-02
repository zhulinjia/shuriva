import assert from "node:assert/strict"

// Real catalog and editor, with an isolated browser fixture. Inject a save failure
// and a draft carrying a follow-up so both UI delivery paths are deterministic.
export default async function focus(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const { catalogPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: "切换目录", engine: "sqlite", config: { path: catalogPath } },
    })
    assert.ok(source.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const composer = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const url = origin + "/api/assistant/turns"
    const workspaces = origin + "/api/workspaces"
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    async function send(input, text) {
        if (text) await input.fill(text)
        const done = page.waitForResponse(url)
        await input.press("Enter")
        const response = await done
        assert.ok(response.ok(), await response.text())
        return { request: response.request().postDataJSON(), result: await response.json() }
    }
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 切换目录").check()
    await button("确认选择").click()
    const first = await send(composer, "列出这些表")
    const choose = table => button("选择 切换目录 · " + table).click()
    await choose("dataset_0")
    await button("仅限此表").click()
    await button("解除限制").click()
    await button("清除选择").click()
    await send(composer, "列出这些表")
    await choose("dataset_0")
    await choose("dataset_1")
    const changed = await send(composer, "查看选定表的字段")
    assert.equal(changed.request.conversationId, first.request.conversationId)
    assert.equal(changed.request.focus.tableName, "dataset_1")
    assert.equal(changed.request.tableTarget, undefined)
    assert.equal(changed.request.continuation, undefined)
    assert.equal(changed.result.blocks[0].title, "切换目录 · dataset_1")
    const again = await send(composer, "列出这些表")
    assert.equal(again.request.focus, undefined)
    assert.equal(again.request.continuation, undefined)
    assert.equal(again.request.dialogueRef, changed.result.dialogueRef)
    assert.ok(again.result.blocks[0].rows.length > 1)
    await button("下一页").click()
    await choose("records")
    await page.route(url, async route => {
        const response = await route.fetch()
        const body = await response.json()
        if (!response.ok()) return route.fulfill({ response })
        body.blocks.push({ kind: "question", text: "还需要哪些字段？", options: [{ label: "只改标题" }] })
        await route.fulfill({ response, json: body })
    }, { times: 1 })
    const created = await send(composer, "用选定的表创建工作台")
    assert.equal(created.request.focus.tableName, "records")
    await page.getByText("没有符合条件的数据。", { exact: true }).waitFor()
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    await button("只改标题").click()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    assert.equal(await editor.inputValue(), "只改标题")
    const saved = page.waitForResponse(r => r.url() === workspaces && r.request().method() === "POST")
    await button("保存工作台").click()
    const workspace = await (await saved).json()
    await button("保存工作台").waitFor({ state: "hidden" })
    await page.route(url, route => {
        const input = route.request().postDataJSON()
        const document = input.editor.document
        document.components[0].title = "重试后保存的列表"
        return route.fulfill({ json: {
            requestId: input.requestId, traceId: crypto.randomUUID(), dialogueRef: input.dialogueRef,
            blocks: [{ kind: "draft", mode: "edit", document },
                { kind: "question", text: "要继续调整吗？", modelText: true, options: [{ label: "查看目录" }] }],
        } })
    }, { times: 1 })
    const endpoint = workspaces + "/" + workspace.id
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: "未保存" } }), { times: 1 })
    const edit = await send(editor, "调整标题")
    assert.equal(edit.request.conversationId, first.request.conversationId)
    assert.equal(edit.request.dialogueRef, created.result.dialogueRef)
    await page.getByText("助手已生成修改草稿。保存失败，草稿已保留，请重试。", { exact: true }).waitFor()
    assert.equal(await page.getByText("修改已保存。", { exact: true }).count(), 0)
    assert.equal(await button("查看目录").count(), 0)
    const receipt = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PUT")
    await button("保存修改").click()
    const retried = await (await receipt).json()
    assert.equal(retried.document.components[0].title, "重试后保存的列表")
    const followUp = page.getByText("要继续调整吗？", { exact: true }).locator("..")
    await followUp.getByText("模型说明", { exact: true }).waitFor()
    assert.equal(await followUp.getByText(/本轮没有执行查询或保存修改/).count(), 0)
    await button("查看目录").click()
    assert.equal(await editor.inputValue(), "查看目录")
    const following = await send(editor, "列出这些表")
    assert.deepEqual(following.request.events, ["save_failed"])
    assert.equal(following.request.conversationId, first.request.conversationId)
    assert.equal(following.request.editor.recent.revision, retried.revision)
    assert.equal(following.request.continuation?.optionIndex, undefined)
    await page.route(url, route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(), dialogueRef: "test-pending",
        feedback: { action: "retry", notices: [] },
        blocks: [{ kind: "text", text: "未能生成修改。", refs: [], blocked: "missing_edit" }],
    } }), { times: 1 })
    await send(editor, "继续修改标题")
    await page.getByText("未能生成修改。").waitFor()
    assert.equal(await button("补充原任务").count(), 0)
    const writes = []
    page.on("request", request => {
        if (request.url() === endpoint && request.method() === "PUT") writes.push(request.postDataJSON())
    })
    await page.route(url, route => {
        const { requestId, editor } = route.request().postDataJSON()
        return route.fulfill({ json: { requestId, traceId: crypto.randomUUID(),
            feedback: { action: "none", reviewEdit: true, notices: [] },
            blocks: [{ kind: "draft", mode: "edit", document: { ...editor.document, title: "未确认的标题" } }] } })
    }, { times: 1 })
    const supplement = await send(editor, "改成未确认的标题")
    assert.equal(supplement.request.taskAction, undefined)
    assert.equal(supplement.request.conversationId, first.request.conversationId)
    assert.equal(supplement.request.dialogueRef, "test-pending")
    await page.getByRole("dialog", { name: "确认工作台变更" }).waitFor()
    await button("保留当前草稿").click()
    assert.deepEqual(writes, [])
    await page.route(url, route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        blocks: [{ kind: "text", text: "已保留当前标题。", refs: [] }],
    } }), { times: 1 })
    const declined = await send(editor, "上次修改保存了吗？")
    assert.deepEqual(declined.request.events, ["declined"])
    assert.equal(declined.request.dialogueRef, "test-pending")
    assert.equal(declined.request.editor.document.title, retried.document.title)
    assert.equal(await button("补充原任务").count(), 0)
    // An incomplete report needs confirmation even when the edit flag is missing.
    // Ordinary notifications alone cannot turn a verified edit into a failed task.
    async function withFeedback(title, feedback) {
        await page.route(url, route => {
            const { requestId, editor } = route.request().postDataJSON()
            return route.fulfill({ json: { requestId, traceId: crypto.randomUUID(),
                feedback: { action: "none", ...feedback },
                blocks: [{ kind: "draft", mode: "edit", document: { ...editor.document, title } }] } })
        }, { times: 1 })
        await send(editor, title)
    }
    await withFeedback("待核对的新标题", { notices: [], taskProgress: {
        items: [{ id: "status", requirement: "状态筛选", status: "in_progress" }],
    } })
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    await review.getByText(/待处理 1 项/).waitFor()
    assert.deepEqual(writes, [])
    await button("保留当前草稿").click()
    await review.waitFor({ state: "hidden" })
    const notice = "本轮未添加新的规则。"
    const applied = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PUT")
    await withFeedback("核对后修改标题", { notices: [notice] })
    const actual = await (await applied).json()
    assert.equal(actual.document.title, "核对后修改标题")
    await page.getByText(notice, { exact: true }).waitFor()
    assert.equal(writes.length, 1)
    assert.deepEqual(errors, [])
}
