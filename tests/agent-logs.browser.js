import assert from "node:assert/strict"
import { checkMainNavigation } from "./fixtures/workspace-navigation.js"

const button = (page, name) => page.getByRole("button", { name, exact: true })
const timeline = page => page.getByRole("list", { name: "按执行顺序排列的事件" })
const list = page => page.getByRole("list", { name: "AI 执行记录" })

async function checkWidth(page, width) {
    await page.setViewportSize({ width, height: 720 })
    const overflow = await page.evaluate(async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        return document.documentElement.scrollWidth - innerWidth
    })
    assert.ok(overflow <= 1, "AI execution log overflow at width " + width + ": " + overflow)
}

export default async function agentLogs(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    page.setDefaultTimeout(12000)
    const endpoint = origin + "/api/assistant/executions"
    const requests = []
    page.on("request", request => {
        if (request.url().startsWith(endpoint)) requests.push(new URL(request.url()))
    })
    await page.goto(origin + "/community?workspace=new")
    await button(page, "选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button(page, "确认选择").click()
    const input = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const turns = []
    for (const instruction of ["重复读取记录结构", "连续缺少记录标题"]) {
        await input.fill(instruction)
        const sent = page.waitForResponse(origin + "/api/assistant/turns")
        await input.press("Enter")
        const response = await sent
        assert.ok(response.ok())
        turns.push({ ...await response.json(), conversationId: response.request().postDataJSON().conversationId })
        await button(page, "新对话").waitFor()
    }
    assert.equal(requests.length, 0, "Logs are not read while generating")
    const { traceId, requestId, conversationId } = turns[1]
    assert.equal(turns[0].conversationId, conversationId)
    const arriving = page.waitForResponse(res => new URL(res.url()).pathname === "/api/assistant/executions")
    await button(page, "AI 执行日志").click()
    const initial = await (await arriving).json()
    await list(page).waitFor()
    await checkMainNavigation(page, "AI 执行日志")
    assert.equal(initial.days, 14)
    assert.equal(requests.length, 1, "The list must not fan out to individual details")
    const summary = initial.items.find(item => item.traceId === traceId)
    assert.ok(summary?.detailed && summary.requestId === requestId && !summary.workspaceId)
    assert.equal(summary.state, "finished")
    assert.equal(summary.outcome, "blocked")
    assert.equal(summary.conversationId, conversationId)
    assert.equal(summary.entries, undefined)
    await list(page).getByText(/未归属工作台/).first().waitFor()
    const filter = page.getByRole("form", { name: "筛选 AI 执行日志" })
    const search = filter.getByLabel("请求或链路编号")
    const apply = () => button(filter, "筛选").click()
    await search.fill("bad")
    await apply()
    await filter.getByRole("alert").waitFor()
    assert.equal(requests.length, 1)
    await search.fill(requestId)
    await filter.getByLabel("对话编号").fill(conversationId)
    await filter.getByLabel("执行结果").selectOption("blocked")
    await filter.getByLabel("工作台范围").selectOption("unassigned")
    await filter.getByLabel("开始时间").fill("2025-02-02T08:00")
    await filter.getByLabel("截止时间").fill("2025-02-01T08:00")
    await apply()
    await filter.getByText(/截止时间应晚于开始时间/).waitFor()
    assert.equal(requests.length, 1)
    await filter.getByLabel("开始时间").fill("2000-01-01T00:00")
    await filter.getByLabel("截止时间").fill("2099-12-31T00:00")
    const loaded = page.waitForResponse(res => res.url().startsWith(endpoint) && res.url().includes("until="))
    await apply()
    const matches = await (await loaded).json()
    assert.deepEqual(matches.items.map(item => item.traceId), [traceId])
    const params = requests.at(-1).searchParams
    assert.equal(params.get("conversationId"), conversationId)
    assert.equal(params.get("id"), requestId)
    assert.equal(params.get("outcome"), "blocked")
    assert.equal(params.get("scope"), "unassigned")
    assert.ok(params.get("from") && params.get("until"))
    await checkWidth(page, 320)

    const path = endpoint + "/" + traceId
    const first = page.waitForResponse(path)
    await page.getByRole("link", { name: "查看执行明细 " + traceId }).click()
    let detail = await (await first).json()
    const entries = [...detail.entries]
    await timeline(page).waitFor()
    while (detail.next !== null) {
        const last = entries.at(-1).seq
        assert.equal(detail.next, last)
        const next = page.waitForResponse(path + "?after=" + last)
        await button(page, "加载更多事件").click()
        detail = await (await next).json()
        assert.ok(detail.entries[0].seq > last)
        entries.push(...detail.entries)
    }
    const events = timeline(page).getByRole("listitem")
    await events.nth(entries.length - 1).waitFor()
    assert.deepEqual(await events.locator("summary").evaluateAll(rows =>
        rows.map(row => Number(row.innerText.match(/#(\d+)/)?.[1]))), entries.map(entry => entry.seq))
    assert.deepEqual(entries.map(entry => entry.seq), entries.map((_, i) => i + 1))
    const steps = entries.filter(({ event }) => event.kind === "detail").map(({ event }) => event)
    assert.ok(steps.some(event => event.category === "context" && event.data.context))
    assert.ok(steps.some(event => event.category === "submission"))
    assert.ok(steps.some(event => event.category === "tool_result"))
    assert.ok(steps.some(event => event.category === "diagnostic"))
    assert.ok(steps.some(event => event.category === "outcome"))
    await checkWidth(page, 375)
    await button(page, "查看同一对话").click()
    await list(page).waitFor()
    assert.equal(await filter.getByLabel("对话编号").inputValue(), conversationId)
    assert.equal(await list(page).getByRole("listitem").count(), 2)
    await button(filter, "重置").click()
    await list(page).waitFor()
    await checkWidth(page, 1366)
    await checkDetailPresentation(page, endpoint, summary)
}

async function checkDetailPresentation(page, endpoint, sample) {
    // Exercise the rendering boundary using synthetic records only.
    const traceId = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    const failed = { ...sample, traceId, requestId, outcome: "failed", failure: "timeout" }
    const old = { ...sample, traceId: crypto.randomUUID(), requestId: crypto.randomUUID(), detailed: false, incomplete: true }
    const pageOf = (item, next = null) => ({ days: 14, items: [item], next, writeFailed: false })
    const long = "<img src=x onerror='alert(1)'>" + "列".repeat(16000) + "尾部标识"
    const step = (seq, category, data) => ({ seq, at: seq * 10, event: { kind: "detail", category, modelCall: 1, data } })
    const first = [step(1, "context", { context: { tools: long }, system: "系统提示" }),
        step(2, "submission", { isolated: true }), step(3, "diagnostic", { issues: [{ path: ["title"] }] })]
    const second = [step(4, "changes", { changes: [{ path: ["components", 0, "title"], before: "旧标题", after: "新标题" }] }),
        step(5, "outcome", { result: { previewAvailable: false } }),
        step(6, "archive", { data: { category: "archived_event" } })]
    let error = true
    await page.route(endpoint + "**", async route => {
        const { pathname, searchParams } = new URL(route.request().url())
        if (pathname.endsWith(old.traceId)) return route.fulfill({ json: { summary: old, next: null,
            entries: [{ seq: 1, at: 0, event: { kind: "stage", stage: "input" } }] } })
        if (!pathname.endsWith(traceId)) return route.fulfill({ json: searchParams.has("before") ? pageOf(old) : pageOf(failed, traceId) })
        if (error) {
            error = false
            return route.fulfill({ status: 503, json: { error: "not for display" } })
        }
        const more = searchParams.get("after") === "3"
        return route.fulfill({ json: { summary: failed, entries: more ? second : first, next: more ? null : 3 } })
    })
    await button(page, "刷新").click()
    await list(page).getByText("失败", { exact: true }).waitFor()
    await button(page, "更早").click()
    await list(page).getByText("旧版摘要").waitFor()
    await page.getByRole("link", { name: "查看执行明细 " + old.traceId }).click()
    await page.getByText(/旧版日志仅保留/).waitFor()
    await page.getByText(/部分事件未记录/).waitFor()
    await button(page, "返回列表").click()
    await button(page, "较新").click()
    await page.getByRole("link", { name: "查看执行明细 " + traceId }).click()
    await page.getByRole("alert").filter({ hasText: /读取失败/ }).waitFor()
    assert.doesNotMatch(await page.locator("body").innerText(), /not for display/)
    await button(page, "刷新").click()
    await timeline(page).getByText(/私有步骤，内容已隔离/).waitFor()
    await timeline(page).locator("summary").first().click()
    await timeline(page).locator("summary").filter({ hasText: "请求上下文" }).click()
    await timeline(page).getByText(/尾部标识/).waitFor()
    assert.equal(await timeline(page).locator("img").count(), 0)
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { async writeText(text) { window.copied = text } },
    }))
    await button(page, "复制事件").click()
    assert.deepEqual(JSON.parse(await page.evaluate(() => window.copied)), first[0])
    await checkWidth(page, 320)
    await button(page, "加载更多事件").click()
    await button(page, "差异").click()
    await timeline(page).locator("summary").first().click()
    await timeline(page).locator("summary").filter({ hasText: "变更对比" }).click()
    await timeline(page).getByText("components.0.title").waitFor()
    await timeline(page).getByText("旧标题").waitFor()
    await timeline(page).getByText("新标题").waitFor()
    await checkWidth(page, 320)
    assert.equal(await button(page, "验收").count(), 0)
    await button(page, "交付结果").click()
    await timeline(page).locator("summary").first().click()
    await timeline(page).locator("summary").filter({ hasText: "返回结果" }).click()
    await timeline(page).getByText(/previewAvailable/).waitFor()
    await button(page, "全部事件").click()
    await timeline(page).getByText("已归档事件").waitFor()
}
