import assert from "node:assert/strict"

export default async function assistantRepair(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const calls = async () => (await (await page.request.get(origin + "/test-info")).json()).generationRequests
    const turns = []
    const writesOrReads = []
    page.on("request", (req) => {
        if (req.url() === origin + "/api/assistant/turns") turns.push(req.postDataJSON())
        if (req.url().startsWith(origin + "/api/workspaces") && req.method() !== "GET") writesOrReads.push(req.method())
    })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await page.getByLabel("生成模型", { exact: true }).waitFor()

    async function submit(instruction, expectedCalls) {
        const before = await calls()
        const count = turns.length
        await prompt.fill(instruction)
        const original = await prompt.inputValue()
        const [response] = await Promise.all([
            page.waitForResponse((res) => res.url() === origin + "/api/assistant/turns"),
            button("发送").click(),
        ])
        const data = await response.json()
        assert.equal(turns.length, count + 1)
        assert.equal(turns.at(-1).instruction, original)
        assert.equal(data.requestId, turns.at(-1).requestId)
        assert.equal((await calls()) - before, expectedCalls, "Unexpected repair or repeated model step")
        assert.doesNotMatch(JSON.stringify(data), /fixture-rejected-candidate-never-replay/)
        assert.deepEqual(writesOrReads, [])
        assert.ok(response.ok(), JSON.stringify(data))
        assert.equal(await button("重试本次请求").count(), 0)
        return data
    }

    const repeated = await submit("重复读取记录结构", 3)
    assert.deepEqual(repeated.blocks.map(({ kind }) => kind), ["evidence", "question"])
    assert.equal(repeated.blocks[0].ref, "r1")
    assert.equal(repeated.blocks.at(-1).blocked, "repeat_read")
    await page.getByText(repeated.blocks.at(-1).text, { exact: true }).first().waitFor()
    assert.equal(await button("重试本次请求").count(), 0)
    assert.equal(await button("保存工作台").count(), 0)
    // Discovery, invalid candidate, scoped correction, replan and final invalid candidate.
    const clarification = await submit("连续缺少记录标题", 6)
    assert.equal(turns[1].dialogueRef, repeated.dialogueRef)
    assert.equal(turns[1].continuation?.goal, undefined)
    assert.deepEqual(clarification.blocks.map(({ kind }) => kind), ["question"])
    const [question] = clarification.blocks
    assert.ok(question.choicesRef)
    assert.equal(question.blocked, "validation")
    assert.match(question.text, /标题/)
    await page.getByText(question.text, { exact: true }).first().waitFor()
    assert.equal(await button("打开实时预览").count(), 0)
    assert.equal(await button("保存工作台").count(), 0)
    assert.equal(await page.getByRole("dialog", { name: "确认工作台变更" }).count(), 0)
    const fixed = await submit("尝试补齐记录标题", 5)
    assert.equal(turns[2].dialogueRef, clarification.dialogueRef)
    assert.equal(turns[2].continuation, undefined)
    assert.deepEqual(turns[1].datasourceIds, turns[2].datasourceIds)
    assert.notEqual(fixed.requestId, clarification.requestId)
    assert.equal(fixed.blocks[0].kind, "draft")
    assert.equal(fixed.blocks[0].mode, "create")
    await page.getByRole("heading", { name: "已修正的记录工作台", exact: true }).waitFor()
    await button("打开实时预览").waitFor()
    await button("保存工作台").waitFor()
    assert.equal(await page.getByRole("cell", { name: "Alpha" }).count(), 0)
    assert.deepEqual(writesOrReads, [])
    assert.equal(turns.length, 3)
    await page.reload()
    await button("新对话").waitFor()
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    const corrected = await submit("用半页展示记录明细", 4)
    assert.equal(turns.at(-1).conversationId, turns[2].conversationId)
    assert.equal(turns.at(-1).dialogueRef, fixed.dialogueRef)
    assert.equal(turns.at(-1).continuation, undefined)
    assert.equal(corrected.blocks[0].kind, "draft")
    const { queries, components } = corrected.blocks[0].document
    assert.equal(queries[0].datasourceId, turns.at(-1).datasourceIds[0])
    assert.equal(components[0].queryId, queries[0].id)
    assert.equal(components[0].layout.width, "half")
    await page.getByRole("heading", { name: "记录明细", exact: true }).first().waitFor()
    await button("保存工作台").waitFor()
    assert.deepEqual(writesOrReads, [])
    const workspaces = await page.request.get(origin + "/api/workspaces")
    assert.ok(workspaces.ok())
    assert.deepEqual(await workspaces.json(), [])
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    await editor.fill("列出这些表")
    await editor.press("Enter")
    await button("选择 验收测试库 · records").click()
    await button("清除选择").waitFor()
    await page.reload()
    await page.getByText(/上次选择的表.*已失效/).waitFor()
    await prompt.fill("继续")
    assert.ok(await button("发送").isDisabled())
    await button("清除选择").click()
    await page.getByText(/上次选择的表.*已失效/).waitFor({ state: "hidden" })
    assert.deepEqual(writesOrReads, [])
    return { corrected: true, repeated: true, clarified: true, turns: turns.length }
}
