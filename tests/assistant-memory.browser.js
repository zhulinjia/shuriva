import assert from "node:assert/strict"

export default async function assistantMemory(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const home = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const goal = "统计去重人数，给我两种口径"
    const answer = "第二种，创建记录工作台"
    const check = "核对本页统计口径"
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const send = async (control, instruction) => {
        await control.fill(instruction)
        const pending = page.waitForResponse(origin + "/api/assistant/turns")
        await control.press("Enter")
        const response = await pending
        const body = await response.json()
        assert.ok(response.ok(), `${response.status()} ${body.code} ${body.stage} ${body.error}`)
        await button("取消请求").waitFor({ state: "hidden" })
        const input = response.request().postDataJSON()
        assert.ok(body.dialogueRef)
        assert.ok(!body.dialogueRef.includes(goal))
        assert.ok(!input.dialogue)
        return { input, body }
    }
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    const first = await send(home, goal)
    await page.getByText(/也可以按全部订单去重/).waitFor()
    const second = await send(home, answer)
    assert.equal(second.input.dialogueRef, first.body.dialogueRef)
    assert.equal(second.input.conversationId, first.input.conversationId)
    await page.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    const verify = async () => {
        const { input, body } = await send(editor, check)
        assert.equal(input.conversationId, first.input.conversationId)
        assert.ok(input.dialogueRef)
        assert.equal(body.blocks[0].text, "全部订单，人数去重。")
        await page.getByText("全部订单，人数去重。", { exact: true }).last().waitFor()
        return input
    }
    const draft = await verify()
    assert.equal(draft.dialogueRef, second.body.dialogueRef)
    assert.equal(draft.continuation, undefined)
    // A definitive validation refusal leaves the draft open for the next turn.
    await page.route(origin + "/api/workspaces", route => route.fulfill({ status: 400, json: {
        code: "workspace_invalid_control_binding", error: "控件与字段类型不匹配。",
    } }), { times: 1 })
    await button("保存工作台").click()
    await page.getByRole("alert").filter({ hasText: "首次保存未完成，可继续调整草稿" }).waitFor()
    assert.ok(await editor.isEnabled())
    assert.equal((await verify()).editor.kind, "newDraft")
    const saved = page.waitForResponse(r => r.url() === origin + "/api/workspaces" && r.request().method() === "POST")
    await button("保存工作台").click()
    const workspace = await (await saved).json()
    await button("保存工作台").waitFor({ state: "hidden" })
    const afterSave = await verify()
    assert.equal(afterSave.editor.workspaceId, workspace.id)

    await button("数据源").click()
    await page.getByRole("heading", { name: "数据源", exact: true }).waitFor()
    await page.goBack()
    await button("展开 AI").click()
    await page.getByText(goal, { exact: true }).waitFor()
    await verify()
    await page.reload()
    await button("展开 AI").click()
    assert.ok((await verify()).restoreHistory)
    await page.getByText(goal, { exact: true }).waitFor()
    await send(editor, "列出这些表")
    await button("选择 验收测试库 · records").click()
    await button("仅限此表").click()
    await button("清除选择").waitFor()
    await page.reload()
    await button("展开 AI").click()
    await page.getByText(/上次选择的表.*已失效/).waitFor()
    await editor.fill(check)
    assert.ok(await button("发送").isEnabled())
    await page.getByText(/当前仅可对话/).waitFor()
    await button("清除选择").click()
    assert.equal((await verify()).continuation, undefined)
    await button("新对话").click()
    assert.equal(await page.getByText("全部订单，人数去重。", { exact: true }).count(), 0)
    const fresh = await send(editor, check)
    assert.notEqual(fresh.input.conversationId, first.input.conversationId)
    assert.equal(fresh.input.dialogueRef, undefined)
    assert.equal(fresh.input.continuation, undefined)
    assert.equal(fresh.body.blocks[0].text, "没有先前的统计口径。")

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await send(home, goal)
    await page.getByText(/也可以按全部订单去重/).waitFor()
    await page.reload()
    const notice = page.getByText("发送时将尝试恢复本页对话，并重新核对数据源权限。", { exact: true })
    const title = page.getByRole("heading", { name: "新建工作台", exact: true })
    await notice.waitFor()
    for (const width of [1280, 375, 320]) {
        await page.setViewportSize({ width, height: 800 })
        await button("打开导航").waitFor({ state: width < 768 ? "visible" : "hidden" })
        const heading = await title.boundingBox()
        const hint = await notice.boundingBox()
        assert.equal(hint.x, heading.x)
        assert.ok(hint.y >= heading.y + heading.height - 1 && hint.x + hint.width <= width)
        assert.ok(await notice.evaluate(el => el.scrollWidth <= el.clientWidth))
        await page.screenshot({ path: `.playwright-cli/creation-resume-${width}.png`, animations: "disabled" })
    }
    await button("新对话").click()
    await notice.waitFor({ state: "hidden" })
    assert.deepEqual(errors, [])
}
