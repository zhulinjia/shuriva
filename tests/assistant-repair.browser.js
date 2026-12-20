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
        if (instruction) await prompt.fill(instruction)
        const original = await prompt.inputValue()
        const [response] = await Promise.all([
            page.waitForResponse((res) => res.url() === origin + "/api/assistant/turns"),
            button(instruction ? "发送" : "重试本次请求").click(),
        ])
        const data = await response.json()
        assert.equal(turns.length, count + 1)
        assert.equal(turns.at(-1).instruction, original)
        assert.equal(data.requestId, turns.at(-1).requestId)
        assert.equal((await calls()) - before, expectedCalls, "Unexpected repair or repeated model step")
        assert.doesNotMatch(JSON.stringify(data), /fixture-rejected-candidate-never-replay/)
        assert.deepEqual(writesOrReads, [])
        if (!response.ok()) {
            const notice = page.getByRole("status").filter({ hasText: data.traceId })
            await notice.waitFor()
            await notice.getByText("查看失败详情").click()
            assert.ok((await notice.innerText()).includes(data.error))
            assert.equal(await prompt.inputValue(), original)
            assert.equal(await button(data.retryable ? "重试本次请求" : "发送").isEnabled(), true)
            assert.equal(await button("打开实时预览").count(), 0)
            assert.equal(await button("保存工作台").count(), 0)
            assert.equal(await page.getByRole("dialog", { name: "确认工作台变更" }).count(), 0)
            assert.equal((await calls()) - before, expectedCalls)
        }
        return data
    }

    const repeated = await submit("重复读取记录结构", 3)
    assert.deepEqual(repeated.blocks.map(({ kind }) => kind), ["evidence", "question"])
    assert.equal(repeated.blocks[0].ref, "r1")
    await page.getByText(/请补充要使用的字段或统计口径/).waitFor()
    assert.equal(await button("重试本次请求").count(), 0)
    assert.equal(await button("保存工作台").count(), 0)
    const failed = await submit("连续两次缺少记录标题", 3)
    assert.equal(turns[1].continuation?.goal, "重复读取记录结构")
    assert.equal(failed.code, "ai_invalid_workspace")
    assert.equal(failed.stage, "validation")
    assert.match(failed.error, /标题自动修正后仍未通过校验/)
    assert.equal(failed.action, "retry")
    // Explicit retry must start a fresh turn and release the prior attempt's duplicate guard.
    const retried = await submit(null, 3)
    assert.equal(retried.code, failed.code)
    assert.notEqual(retried.requestId, failed.requestId)
    assert.deepEqual(turns[1].datasourceIds, turns[2].datasourceIds)

    const fixed = await submit("尝试补齐记录标题", 4)
    assert.equal(fixed.blocks[0].kind, "draft")
    assert.equal(fixed.blocks[0].mode, "create")
    await page.getByRole("heading", { name: "已修正的记录工作台", exact: true }).waitFor()
    await button("打开实时预览").waitFor()
    await button("保存工作台").waitFor()
    assert.equal(await page.getByRole("cell", { name: "Alpha" }).count(), 0)
    assert.deepEqual(writesOrReads, [])
    assert.equal(turns.length, 4)
    await page.reload()
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    const corrected = await submit("用半页展示记录明细", 3)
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
    return { corrected: true, repeated: true, retry: true, turns: turns.length }
}
