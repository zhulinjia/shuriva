import assert from "node:assert/strict"
import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

export default async function creationThread(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const thread = page.getByRole("region", { name: "对话记录" })
    const questions = thread.getByRole("group", { name: "我的提问" })
    const privacy = page.getByTitle("AI 接收需求和授权结构，不接收查询记录。", { exact: true })
    const url = origin + "/api/assistant/turns"
    const requests = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === url) requests.push(request.postDataJSON())
    })
    async function send(instruction, blocks, metadata) {
        if (blocks) await page.route(url, route => route.fulfill({ json: {
            requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(), blocks, ...metadata,
        } }), { times: 1 })
        await prompt.fill(instruction)
        const done = page.waitForResponse(url)
        await prompt.press("Enter")
        assert.ok((await done).ok())
        await button("取消请求").waitFor({ state: "hidden" })
    }
    const text = value => [{ kind: "text", text: value, refs: [] }]
    const resetSource = () => page.evaluate(id => {
        const channel = new BroadcastChannel("shuriva.source.preferences")
        channel.postMessage({ id, kind: "preferences", sender: "other-tab" })
        channel.close()
    }, requests[0].datasourceIds[0])
    async function revisit(reset = false) {
        await button("数据源").click()
        await page.getByRole("heading", { name: "数据源", exact: true }).waitFor()
        if (reset) await resetSource()
        await page.goBack()
        await prompt.waitFor()
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await privacy.waitFor()
    assert.equal(await privacy.evaluate(element => element.tabIndex), -1)
    const first = "帮我统计今天、昨天、最近 7 天和最近 30 天的成功支付订单。"
    const second = "还想看每个时段的支付金额。"
    await send(first, [{ ...text("我会按**支付成功时间**统计订单笔数。最近 7 天和最近 30 天都包含今天。")[0], modelText: true }])
    await thread.getByText(/模型说明 · 本轮没有执行查询或保存修改/).waitFor()
    await send(second, text("每个时段会同时显示**支付笔数**和**实付金额**。\n\n订单里有多种币种，金额会按币种分别汇总，方便你核对。"))
    await thread.getByText(/每个时段会同时显示/).waitFor()
    assert.deepEqual(await questions.allTextContents(), [first, second])
    assert.equal(requests[1].continuation, undefined)
    assert.equal(requests[1].conversationId, requests[0].conversationId)
    assert.ok(await prompt.evaluate(input => input === document.activeElement && !input.value))
    await page.screenshot({ path: ".playwright-cli/creation-thread-desktop.png", animations: "disabled" })
    await revisit()
    await thread.getByText(/每个时段会同时显示/).waitFor()
    await thread.getByText(/模型说明 · 本轮没有执行查询或保存修改/).waitFor()
    assert.deepEqual(await questions.allTextContents(), [first, second])
    assert.equal(requests.length, 2)
    const third = "先按人民币汇总。"
    await send(third, [...text("已选人民币。"), { kind: "question", text: "退款订单如何处理？", options: [{ label: "单独列出" }] }])
    await button("单独列出").waitFor()
    await revisit()
    await thread.getByText("已选人民币。").waitFor()
    await button("单独列出").waitFor()
    assert.equal(requests[2].conversationId, requests[0].conversationId)
    assert.equal(requests[2].continuation, undefined)
    assert.equal(requests[2].conversationId, requests[0].conversationId)
    await button("单独列出").click()
    assert.equal(await prompt.inputValue(), "单独列出")
    await send("单独列出", text("退款订单会单独显示。"))
    await thread.getByText("退款订单会单独显示。").waitFor()
    assert.equal(await button("单独列出").count(), 0)
    assert.equal(await thread.getByText("退款订单如何处理？").count(), 1)
    assert.doesNotMatch(JSON.stringify(requests), /每个时段会同时显示|支付成功时间|退款订单如何处理/)
    for (const [width, height] of [[1008, 552], [375, 667], [320, 560]]) {
        await page.setViewportSize({ width, height })
        await thread.evaluate(element => { element.scrollTop = element.scrollHeight })
        const before = await prompt.boundingBox()
        assert.ok(before && before.y > 0 && before.y + before.height < height)
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
            document.documentElement.scrollHeight <= innerHeight))
        assert.ok(await thread.evaluate(element => element.scrollWidth <= element.clientWidth))
        const [info, submit, model] = await Promise.all([privacy, button("发送"), page.getByLabel("生成模型", { exact: true })].map(item => item.boundingBox()))
        assert.ok(Math.abs(info.y - submit.y) < 8 && Math.abs(info.y - model.y) < 8 && model.width > 54, JSON.stringify({ width, info, submit, model }))
        if (width === 1008) await page.screenshot({ path: ".playwright-cli/creation-thread-compact.png", animations: "disabled" })
        if (width === 375) await page.screenshot({ path: ".playwright-cli/creation-thread-mobile.png", animations: "disabled" })
        await thread.evaluate(element => { element.scrollTop = 0 })
        await button("回到最新消息").click()
        await button("回到最新消息").waitFor({ state: "hidden" })
        assert.deepEqual(await prompt.boundingBox(), before)
    }
    const gate = Promise.withResolvers()
    await page.route(url, async route => {
        await gate.promise
        await route.fulfill({ json: {
            requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
            blocks: text("统计说明。\n\n" + "较长的分段内容。\n\n".repeat(30)),
        } })
    }, { times: 1 })
    await prompt.fill("说明统计口径。")
    await prompt.press("Enter")
    await button("取消请求").waitFor()
    await thread.evaluate(element => { element.scrollTop = 0 })
    await button("回到最新消息").waitFor()
    gate.resolve()
    await thread.getByText("统计说明。", { exact: true }).waitFor()
    assert.equal(await thread.evaluate(element => element.scrollTop), 0)
    await send("先暂停图表，取消导出", text("已调整任务。"), {
        dialogueRef: "isolated-task-reference",
        feedback: { action: "none", notices: [], taskProgress: { items: [
            { id: "chart", requirement: "分类图表", status: "paused" },
            { id: "export", requirement: "导出", status: "cancelled" },
        ] } },
    })
    const progress = thread.getByRole("region", { name: "需求进度" })
    await progress.getByText(/导出 · 已取消/).waitFor()
    await progress.getByText("已暂停", { exact: true }).waitFor()
    assert.equal(await button("继续完善").count(), 0)
    await button("恢复此项").click()
    assert.match(await prompt.inputValue(), /恢复.*第 1 项/)
    assert.doesNotMatch(await prompt.inputValue(), /图表|导出/)
    await prompt.clear()
    await button("新对话").click()
    await thread.waitFor({ state: "hidden" })
    assert.equal(await page.getByText(first).count(), 0)
    await page.setViewportSize({ width: 1280, height: 860 })
    await send("再问一轮", text("开始新话题。"))
    assert.equal(requests.at(-1).continuation, undefined)
    assert.notEqual(requests.at(-1).conversationId, requests[0].conversationId)
    // Simulate a transport that returns the old result even after cancellation.
    await page.evaluate(() => {
        const fetch = window.fetch
        window.fetch = (input, init) => {
            if (!String(input).endsWith("/api/assistant/turns")) return fetch(input, init)
            window.fetch = fetch
            const turn = JSON.parse(init.body)
            return new Promise(resolve => {
                window.releaseOldTurn = () => {
                    resolve(Response.json({ requestId: turn.requestId, traceId: crypto.randomUUID(),
                        blocks: [{ kind: "text", refs: [], text: "已过期的结果" }] }))
                    return { cancelled: init.signal.aborted, conversationId: turn.conversationId }
                }
            })
        }
    })
    await prompt.fill("先统计本月")
    await prompt.press("Enter")
    await button("停止并修改需求").click()
    await page.waitForFunction(() => document.activeElement?.id === "create-prompt")
    assert.equal(await prompt.inputValue(), "先统计本月")
    await send("改为统计上月", text("已改用上月。"))
    const stale = await page.evaluate(() => window.releaseOldTurn())
    assert.equal(stale.cancelled, true)
    assert.equal(stale.conversationId, requests.at(-1).conversationId)
    assert.ok(requests.at(-1).events.includes("cancelled"))
    await thread.getByText("已改用上月。").waitFor()
    assert.doesNotMatch(await thread.innerText(), /已过期的结果/)
    await send("临时提案", [{ kind: "text", text: "仅本轮可见。", privateContext: true, refs: [] }])
    await thread.getByText("仅本轮可见。").waitFor()
    await revisit()
    await thread.getByText("开始新话题。").waitFor()
    assert.doesNotMatch(await thread.innerText(), /临时提案|仅本轮可见/)
    await thread.getByText("本轮涉及私有内容，未保留提问和回复。").waitFor()
    await send("选表", [{ kind: "question", text: "选择一张表", options: [{ label: "目录中的表", ref: "table-reference" }] }])
    assert.equal(requests.at(-1).continuation, undefined)
    await button("目录中的表").click()
    assert.equal(await prompt.inputValue(), "目录中的表")
    await resetSource()
    await thread.getByText("选择一张表").waitFor({ state: "hidden" })
    assert.equal(await prompt.inputValue(), "")
    await send("继续统计", text("选择统计口径。"))
    await prompt.fill("手写草稿")
    await revisit(true)
    assert.equal(await prompt.inputValue(), "手写草稿")
    assert.equal(await thread.getByText("选择统计口径。").count(), 0)
    await send("核对数据", text("已重新核对数据。"))
    assert.equal(requests.at(-1).conversationId, requests.at(-2).conversationId)
    assert.equal(requests.at(-1).continuation, undefined)
    await send("创建记录工作台")
    await page.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    const sidebar = page.getByRole("complementary", { name: "AI 工作台助手" })
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    await sidebar.getByText("已重新核对数据。", { exact: true }).waitFor()
    assert.equal(await sidebar.getByText("核对数据", { exact: true }).count(), 1)
    assert.equal(await sidebar.getByText("已重新核对数据。", { exact: true }).count(), 1)
    assert.equal(await sidebar.getByText(first).count(), 0)
    await resetSource()
    await sidebar.getByText("核对数据", { exact: true }).waitFor({ state: "detached" })

    // Leaving a discussion and explicitly creating again is distinct from Back.
    await button("我的工作台").click()
    await button("放弃并离开").click()
    await button("创建工作台").waitFor()
    await page.goBack()
    await page.getByRole("heading", { name: "想看什么数据？" }).waitFor()
    assert.equal(await thread.count(), 0)
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await send("确认上一个任务的范围", text("只属于上一项任务。"), { dialogueRef: "old-task-ref" })
    const old = requests.at(-1)
    await prompt.fill("上一个任务未发出的补充")
    await openWorkspaceCreation(page)
    await page.getByRole("heading", { name: "想看什么数据？" }).waitFor()
    assert.equal(await prompt.inputValue(), "")
    assert.equal(await thread.count(), 0)
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await send("独立的另一项任务", text("这是新的回复。"))
    assert.notEqual(requests.at(-1).conversationId, old.conversationId)
    for (const field of ["dialogueRef", "continuation", "restoreHistory", "events", "focus", "tableTarget"]) {
        assert.equal(requests.at(-1)[field], undefined, field)
    }
    assert.deepEqual(await questions.allTextContents(), ["独立的另一项任务"])
    assert.doesNotMatch(await thread.innerText(), /上一项任务/)
    assert.deepEqual(errors, [])
}
