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
    const process = page.locator("details").filter({ has: page.locator('ol[aria-label="本轮处理过程"]') }).first()
    await process.locator("summary").filter({ hasText: "读取表结构" }).click()
    assert.match(await process.innerText(), /工具调用 · 读取表结构 describe_dataset · 成功/)
    assert.doesNotMatch(await process.innerText(), /records|Alpha|验收测试库/)
    await button("本轮处理详情").click()
    const details = page.locator('[data-slot="popover-content"]').filter({ hasText: "AI 处理详情" })
    await details.getByText(/任务未完成 · 总耗时 \d+ ms/).waitFor()
    const report = await details.innerText()
    assert.ok(report.includes(interrupted.traceId))
    assert.match(report, /多次查看了相同的信息/)
    assert.match(report, /读取表结构 · 成功/)
    assert.match(report, /请求模型/)
    assert.doesNotMatch(report, /records|Alpha|重复读取记录结构|验收测试库/)
    assert.ok(requests.includes(turns + "/" + interrupted.requestId + "/diagnostics?traceId=" + interrupted.traceId))
    await page.keyboard.press("Escape")
    await details.waitFor({ state: "hidden" })

    const reason = "当前工具不支持这个参数，请选择其他模型。"
    await page.route(turns, route => route.fulfill({ status: 400, json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        activity: [{ kind: "system", tool: "validation", code: "failed" }, { kind: "reuse", tool: "describe_dataset", code: "same_request" }],
        dialogueRef: route.request().postDataJSON().dialogueRef, error: reason, code: "ai_invalid_tool_call", stage: "tool", retryable: false, action: "reselect",
    } }), { times: 1 })
    await prompt.fill("保留精确的校验原因")
    await button("发送").click()
    await page.getByText(reason, { exact: false }).first().waitFor()
    assert.equal(await prompt.inputValue(), "保留精确的校验原因")
    const refused = page.locator("details").filter({ hasText: "处理过程 · 系统、复用已有结果" }).last()
    await refused.locator("summary").click()
    await refused.getByText(/复用已有结果 · 读取表结构/).waitFor()
    if (await process.getAttribute("open") === null) await process.locator("summary").click()
    assert.match(await process.innerText(), /describe_dataset/)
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
    await page.route(turns, route => route.fulfill({ status: 503, json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(), dialogueRef: "sealed-failure",
        error: "连接中断。", code: "ai_provider_unavailable", stage: "model", retryable: true, action: "retry",
    } }), { times: 1 })
    await prompt.fill("改查订单")
    await prompt.press("Enter")
    await page.getByText(/连接中断。/).first().waitFor()
    await page.route(turns, route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        blocks: [{ kind: "text", modelText: true, blocked: "validation", text: "上次没有完成查询。", refs: [] }],
    } }), { times: 1 })
    const followUp = page.waitForRequest(turns)
    await prompt.fill("为什么失败？")
    await prompt.press("Enter")
    const request = (await followUp).postDataJSON()
    assert.equal(request.dialogueRef, "sealed-failure")
    assert.equal(request.events, undefined, "A sealed failure acknowledges previously submitted events")
    assert.equal(request.taskAction, undefined)
    await page.getByText("本轮未完成 · 模型说明", { exact: true }).last().waitFor()
    return { pending: true, completed: true, failure: true }
}
