import assert from "node:assert/strict"

export default async function assistantDiagnostics(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const turns = origin + "/api/assistant/turns"
    const requests = []
    page.on("request", request => {
        if (request.url().startsWith(turns + "/")) requests.push(request.url())
    })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    assert.deepEqual(requests, [])

    // Hold only the delivery of the real response, so the server can already report the final tool outcome.
    const delivery = Promise.withResolvers()
    await page.route(turns, async route => {
        const response = await route.fetch()
        await delivery.promise
        await route.fulfill({ response })
    }, { times: 1 })
    await prompt.fill("重复读取记录结构")
    const completed = page.waitForResponse(response => response.url() === turns)
    await button("发送").click()
    try {
        const live = page.locator("[data-assistant-stage]")
        await live.filter({ hasText: "任务未完成" }).waitFor()
        assert.match(await live.innerText(), /读取表结构 · 成功 · \d+ ms/)
    } finally {
        delivery.resolve()
    }
    const interrupted = await (await completed).json()
    assert.equal(interrupted.blocks.at(-1).blocked, "repeat_read")
    await page.locator("[data-assistant-stage]").waitFor({ state: "hidden" })
    assert.ok(requests.includes(turns + "/" + interrupted.requestId + "/diagnostics"))
    await button("本轮处理详情").click()
    const details = page.locator('[data-slot="popover-content"]').filter({ hasText: "AI 处理详情" })
    await details.getByText(/任务未完成 · 总耗时 \d+ ms/).waitFor()
    const report = await details.innerText()
    assert.ok(report.includes(interrupted.traceId))
    assert.match(report, /读取表结构 · 成功/)
    assert.match(report, /请求模型/)
    assert.doesNotMatch(report, /records|Alpha|重复读取记录结构|验收测试库/)
    assert.ok(requests.includes(turns + "/" + interrupted.requestId + "/diagnostics?traceId=" + interrupted.traceId))
    await page.keyboard.press("Escape")
    await details.waitFor({ state: "hidden" })

    const reason = "当前工具不支持这个参数，请选择其他模型。"
    await page.route(turns, route => route.fulfill({ status: 400, json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        error: reason, code: "ai_invalid_tool_call", stage: "tool", retryable: false, action: "reselect",
    } }), { times: 1 })
    await prompt.fill("保留精确的校验原因")
    await button("发送").click()
    await page.getByText(reason, { exact: false }).first().waitFor()
    assert.equal(await prompt.inputValue(), "保留精确的校验原因")
    assert.equal(await page.getByText(/助手调用工具时出错/).count(), 0)

    const offline = await page.request.post(origin + "/test-related/model-off", {
        headers: { origin, "x-shuriva-request": "1" },
    })
    assert.ok(offline.ok())
    await prompt.fill("模型不可用时保留输入")
    const failed = page.waitForResponse(response => response.url() === turns)
    await button("发送").click()
    const failure = await (await failed).json()
    assert.equal(failure.code, "ai_provider_unavailable")
    const notice = page.getByRole("status").filter({ hasText: failure.traceId })
    await notice.getByText("查看失败详情").click()
    await notice.getByRole("button", { name: "本轮处理详情" }).click()
    await details.getByText(/未完成 · 总耗时 \d+ ms/).waitFor()
    assert.ok((await details.innerText()).includes(failure.traceId))
    assert.doesNotMatch(await details.innerText(), /模型不可用时保留输入/)
    assert.equal(await prompt.inputValue(), "模型不可用时保留输入")
    return { pending: true, completed: true, failure: true }
}
