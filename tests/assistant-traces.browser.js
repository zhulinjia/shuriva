import assert from "node:assert/strict"

export default async function traceHistory(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    page.setDefaultTimeout(12000)
    const button = name => page.getByRole("button", { name, exact: true }).first()
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    const send = async instruction => {
        const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
        await prompt.fill(instruction)
        const response = page.waitForResponse(origin + "/api/assistant/turns")
        await prompt.press("Enter")
        return (await response).json()
    }
    const topic = "列出各类记录并给出可用筛选条件"
    await page.route(origin + "/api/assistant/turns", route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        blocks: [{ kind: "text", text: "普通回复中的未确认内容", refs: [] }],
    } }), { times: 1 })
    await send(topic)
    await button("新对话").waitFor()
    const followUp = page.waitForRequest(origin + "/api/assistant/turns")
    const first = await send("重复读取记录结构")
    const input = (await followUp).postDataJSON()
    assert.equal(input.continuation, undefined)
    assert.ok(input.conversationId)
    assert.equal(input.dialogueRef, undefined, "A synthetic reply without a server ticket cannot mint conversation history")
    await button("新对话").waitFor()
    const second = await send("连续缺少记录标题")
    assert.deepEqual(second.blocks.map(block => block.kind), ["text"])
    assert.equal(second.blocks[0].modelText, true)
    assert.equal(second.blocks[0].blocked, "no_progress")
    const draft = (await followUp).headers()["x-shuriva-log-draft"]
    assert.ok(draft)
    const created = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1", "x-shuriva-log-draft": draft },
        data: {
            version: 3, title: "对话记录",
            queries: [{
                id: "q",
                datasourceId: input.datasourceIds[0],
                table: "records",
                fields: ["id", "name"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name FROM records",
                identity: "id",
            }],
            components: [{ id: "list", type: "table", title: "记录表", queryId: "q" }],
        },
    })
    assert.equal(created.status(), 201)
    const { id } = await created.json()
    const endpoint = origin + "/api/workspaces/" + id + "/logs"
    await page.goto(origin + "/community")
    const open = button("运行日志 对话记录")
    await open.waitFor()
    assert.equal(await button("运行日志").count(), 0)
    await page.route("**/assets/workspace-logs-*.js", route => route.abort(), { times: 1 })
    await open.click()
    await page.getByRole("alert").filter({ hasText: "运行日志加载失败" }).waitFor()
    assert.ok(await button("对话记录").isEnabled(), "A failed console download must leave the catalog usable")
    await page.reload()
    await open.waitFor()
    const calls = []
    page.on("request", request => {
        if (request.url().startsWith(endpoint)) calls.push(request.url())
    })
    const response = page.waitForResponse(res => res.url().startsWith(endpoint))
    await open.click()
    const viewport = page.getByRole("region", { name: "日志控制台" })
    const rows = page.getByRole("list", { name: "日志事件" })
    const data = await (await response).json()
    assert.equal(data.items.length, 3)
    const total = data.items.reduce((sum, item) => sum + (item.kind === 'ai' ? item.events.length + 2 : 1), 0)
    await rows.locator('[aria-posinset="' + total + '"]').waitFor()
    assert.equal(data.items.find(row => row.traceId === first.traceId)?.outcome, "blocked")
    const rejected = data.items.find(row => row.traceId === second.traceId)
    assert.equal(rejected?.outcome, "blocked")
    assert.ok(!JSON.stringify(rejected).includes(second.blocks[0].text))
    assert.ok(rejected.correctionUsage?.local > 0)
    assert.equal(rejected.correctionUsage.resubmit, 0)
    const detail = rejected.events.find(({ event }) => event.parameterIssues?.length)?.event
    assert.match(detail.proposalVersion, /^[a-f0-9]{16}$/)
    assert.deepEqual(detail.parameterIssues[0].path, ["title"])
    await rows.getByText(/任务未完成 · 连续操作未能推进任务/).first().waitFor()
    assert.equal(calls.length, 1, "No per-request fan-out")
    assert.equal(await page.getByRole("dialog").count(), 1)
    assert.doesNotMatch(await rows.innerText(), /records|Alpha|连续缺少记录标题|验收测试库/)
    assert.equal(await page.getByLabel("开始时间").count(), 0)
    await button("日志说明").click()
    await page.getByText(/仅保留脱敏摘要/).waitFor()
    await page.keyboard.press("Escape")
    await viewport.evaluate(el => { el.scrollTop = 0 })
    const info = async item => {
        await rows.getByRole("button", { name: "请求信息 " + item.requestId.slice(0, 8) }).first().click()
        await page.getByText(item.traceId, { exact: true }).waitFor()
    }
    assert.doesNotMatch(await rows.innerText(), /未关联工作台/)
    assert.doesNotMatch(await rows.innerText(), /提示词|模型调用|程序 |链路 |查看同一对话/)
    await info(first)
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { async writeText(value) { window.copiedId = value } },
    }))
    await button("复制请求编号").click()
    assert.equal(await page.evaluate(() => window.copiedId), first.requestId)
    await button("查看同一对话").click()
    await button("查看全部日志").waitFor()
    await page.getByText(/2 次请求 · /).waitFor()
    await button("查看全部日志").click()
    const search = page.getByLabel("请求或链路编号")
    await search.fill("bad")
    await search.press("Enter")
    await page.getByText(/请填写完整编号/).waitFor()
    await search.fill(first.requestId)
    await page.getByText(/1 次请求 · /).waitFor()
    await info(first)
    await button("查看同一对话").click()
    await page.getByText(/2 次请求 · /).waitFor()
    await button("返回筛选结果").click()
    assert.equal(await search.inputValue(), first.requestId)
    await button("清空编号").click()
    await page.getByText(/3 次请求 · /).waitFor()
    await page.getByLabel("执行结果").selectOption("cancelled")
    await page.getByText("没有符合条件的运行日志").waitFor()
    await search.fill("bad")
    await search.press("Enter")
    await page.getByText(/请填写完整编号/).waitFor()
    await button("清空筛选").click()
    await rows.waitFor()
    assert.equal(await search.inputValue(), "")
    assert.equal(await page.getByText(/请填写完整编号/).count(), 0)
    await button("更多筛选").click()
    await page.getByLabel("模型指纹").selectOption({ index: 1 })
    await page.getByLabel("开始时间").fill("2026-03-02T08:30")
    await page.getByLabel("截止时间").fill("2026-03-01T08:30")
    await button("应用筛选").click()
    await page.getByText(/截止时间应晚于开始时间/).waitFor()
    await page.getByLabel("开始时间").fill("2026-02-01T08:30")
    const filtered = page.waitForRequest(request => request.url().startsWith(endpoint) && request.url().includes("until="))
    await button("应用筛选").click()
    const params = new URL((await filtered).url()).searchParams
    assert.ok(params.has("provider") && params.has("model") && params.has("from"))
    await page.getByRole("button", { name: /移除时间筛选/ }).click()
    await rows.waitFor()
    await page.getByLabel("执行结果").selectOption("question")
    await page.getByText("没有符合条件的运行日志").waitFor()
    await page.getByLabel("执行结果").selectOption("blocked")
    await page.getByText(/2 次请求 · /).waitFor()
    await info(second)
    await page.getByText(/局部修复 \d+ 次 · 完整重提 0 次/).waitFor()
    await page.keyboard.press("Escape")
    await search.fill("bad")
    await search.press("Enter")
    await button("重置").click()
    await page.getByText(/3 次请求 · /).waitFor()
    assert.equal(await search.inputValue(), "")
    assert.equal(await page.getByText(/请填写完整编号/).count(), 0)
    assert.equal(await page.getByLabel("执行结果").inputValue(), "")
    await page.setViewportSize({ width: 320, height: 568 })
    await button("更多筛选").click()
    await page.getByLabel("开始时间").waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await button("取消").click()
    await page.keyboard.press("Escape")
    await rows.waitFor({ state: "hidden" })
    const saved = await checkWorkspaceLabels(page, origin, input, rows)
    await checkRepairDiagnostics(page, endpoint, data, open, rows)
    await checkVirtualConsole(page, endpoint, viewport, data, id, open)
    await checkWorkspaceView(page, origin, saved)
}

async function checkWorkspaceView(page, origin, saved) {
    const { id, requestId } = saved[1]
    const endpoint = origin + "/api/workspaces/" + id
    const headers = { origin, "x-shuriva-request": "1" }
    const { revision } = await (await page.request.get(endpoint)).json()
    const runtime = await page.request.post(endpoint + "/logs/runtime", { headers, data: { revision, code: "render_failure" } })
    assert.ok(runtime.ok())
    for (let i = 0; i < 25; i++) {
        const result = await page.request.post(endpoint + "/query", { headers, data: { revision, componentId: "list" } })
        assert.ok(result.ok(), await result.text())
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.goto(origin + "/community")
    const paths = []
    page.on("request", request => {
        const path = new URL(request.url()).pathname
        if (path.endsWith("/logs")) paths.push(path)
    })
    await page.getByRole("button", { name: "运行日志 会员统计" }).click()
    const scope = page.getByRole("dialog", { name: "工作台日志 · 会员统计" })
    const rows = scope.getByRole("list", { name: "日志事件" })
    const btn = name => scope.getByRole("button", { name, exact: true })
    await rows.getByText(/读取组件数据/).first().waitFor()
    await checkConsoleLayout(scope)
    await btn("更早").click()
    await scope.getByText("第 2 页").waitFor()
    // The console opens at the newest line. Earlier events may be outside the virtual window.
    await scope.getByRole("region", { name: "日志控制台" }).evaluate(el => { el.scrollTop = 0 })
    await rows.getByText(/创建工作台 · 成功/).waitFor()
    await btn("较新").click()
    await scope.getByText("第 1 页").waitFor()
    await btn("更多筛选").click()
    await page.getByLabel("开始时间").waitFor()
    assert.equal(await page.getByLabel("所属工作台").count(), 0)
    await page.keyboard.press("Escape")
    const kinds = scope.getByRole("group", { name: "日志类型" })
    const kindButton = name => kinds.getByRole("button", { name, exact: true })
    assert.equal(await kindButton("全部").getAttribute("aria-pressed"), "true")
    for (const [kind, pattern] of [["查询", /读取组件数据/], ["操作", /创建工作台 · 成功/], ["运行", /组件渲染 · 失败/]]) {
        await kindButton(kind).click()
        assert.equal(await kindButton(kind).getAttribute("aria-pressed"), "true")
        await rows.getByText(pattern).first().waitFor()
        assert.doesNotMatch(await rows.innerText(), /订单看板|会员统计|未关联工作台/)
    }
    await kindButton("AI").click()
    await rows.getByRole("button", { name: "请求信息 " + requestId.slice(0, 8) }).first().click()
    await page.getByRole("button", { name: "查看同一对话" }).click()
    await scope.getByText(/1 次请求 ·/).waitFor()
    await btn("返回筛选结果").click()
    await scope.getByLabel("请求或链路编号").fill(saved[0].requestId)
    await scope.getByText("没有符合条件的运行日志").waitFor()
    await btn("清空筛选").click()
    await rows.getByText(/读取组件数据/).first().waitFor()
    await btn("刷新").click()
    await page.setViewportSize({ width: 375, height: 768 })
    await rows.waitFor()
    await checkConsoleLayout(scope)
    assert.ok(paths.length >= 10 && paths.every(path => path === "/api/workspaces/" + id + "/logs"))
    await page.keyboard.press("Escape")
    await scope.waitFor({ state: "hidden" })
    assert.equal(page.url(), origin + "/community")

    await page.getByRole("button", { name: "运行日志 会员统计" }).click()
    await kindButton("AI").click()
    await rows.getByRole("button", { name: "请求信息 " + requestId.slice(0, 8) }).first().click()
    await page.getByRole("link", { name: "查看 AI 执行明细" }).click()
    const overview = page.getByRole("region", { name: "本轮概况" })
    await overview.getByText(requestId, { exact: true }).waitFor()
    await overview.getByText(id, { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get("section"), "ai-logs")
}

async function checkConsoleLayout(scope) {
    const size = await scope.evaluate(async el => {
        await Promise.allSettled(el.getAnimations().map(animation => animation.finished))
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        const rect = el.getBoundingClientRect()
        const region = el.querySelector('[aria-label="日志控制台"]')
        return { width: innerWidth, height: innerHeight, top: rect.top, bottom: rect.bottom, dialog: rect.width,
            extra: el.scrollWidth - el.clientWidth, console: region.clientHeight, overflow: region.scrollWidth - region.clientWidth }
    })
    assert.ok(size.top >= 0 && size.bottom <= size.height + 1 && size.dialog >= size.width * 0.65 &&
        size.extra <= 1 && size.console > 200 && size.overflow <= 1, "Log layout " + JSON.stringify(size))
}

async function checkWorkspaceLabels(page, origin, { datasourceIds, aiModel }, rows) {
    const headers = { origin, "x-shuriva-request": "1" }
    const saved = []
    const conversationId = crypto.randomUUID()
    for (const title of ["订单看板", "会员统计", "订单看板"]) {
        const created = await page.request.post(origin + "/api/workspaces", { headers, data: {
            version: 3, title,
            queries: [{
                id: "q",
                datasourceId: datasourceIds[0],
                table: "records",
                fields: ["id", "name"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name FROM records",
                identity: "id",
            }],
            components: [{ id: "list", type: "table", title: "记录表", queryId: "q" }],
        } })
        assert.equal(created.status(), 201, await created.text())
        const { id, revision, document } = await created.json()
        const requestId = crypto.randomUUID()
        const result = await page.request.post(origin + "/api/assistant/turns", { headers, data: {
            requestId, conversationId, instruction: "重复读取记录结构", surface: "edit", aiModel, datasourceIds,
            editor: { kind: "saved", workspaceId: id, document, revision, localRevision: 0 },
        } })
        assert.ok((await result.json()).traceId)
        saved.push({ id, label: title === "订单看板" ? id.slice(0, 8) + " · " + title : title, requestId })
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.reload()
    const requests = new Set()
    const orderButtons = page.getByRole("button", { name: "运行日志 订单看板" })
    await orderButtons.nth(1).waitFor()
    for (const index of [0, 1]) {
        const loaded = page.waitForResponse(res => new URL(res.url()).pathname.endsWith("/logs"))
        await orderButtons.nth(index).click()
        const { items } = await (await loaded).json()
        const item = items.find(row => row.kind === "ai")
        assert.ok(item && saved.some(s => s.id === item.workspaceId && s.requestId === item.requestId))
        assert.ok(items.every(row => row.workspaceId === item.workspaceId))
        requests.add(item.requestId)
        await page.getByText(/2 次请求 · /).waitFor()
        await rows.getByRole("button", { name: "请求信息 " + item.requestId.slice(0, 8) }).first().click()
        await page.getByText(item.workspaceId, { exact: true }).waitFor()
        await page.getByRole("button", { name: "查看同一对话" }).click()
        await page.getByText(/1 次请求 · /).waitFor()
        await page.getByRole("button", { name: "查看全部日志" }).click()
        await page.getByText(/2 次请求 · /).waitFor()
        await page.keyboard.press("Escape")
        await rows.waitFor({ state: "hidden" })
    }
    assert.equal(requests.size, 2, "Two same-name workspaces must open distinct logs")
    return saved
}

async function checkRepairDiagnostics(page, endpoint, data, open, rows) {
    // Exercise the console independently of provider latency and response wording.
    const sample = data.items.find(row => row.kind === "ai")
    const model = { kind: "model", purpose: "step", action: "call", observations: 0, bytes: 80 }
    const trace = {
        ...sample, outcome: "draft", calls: 2, inputTokens: 130, outputTokens: 33, elapsedMs: 420,
        repair: "accepted", correctionUsage: { local: 1, resubmit: 0, calls: 1, inputTokens: 40, outputTokens: 9 },
        events: [
            { at: 300, event: { ...model, tool: "propose_workspace", elapsedMs: 300, inputTokens: 90, outputTokens: 24 } },
            { at: 300, event: { kind: "decision", reason: "validation", tool: "propose_workspace",
                stage: "binding", issue: "workspace_invalid_chart_binding" } },
            { at: 420, event: { ...model, tool: "repair_proposal", correction: "local", elapsedMs: 120,
                inputTokens: 40, outputTokens: 9 } },
        ],
    }
    await page.route(endpoint + "**", route => route.fulfill({ json: { ...data, items: [trace] } }), { times: 1 })
    await open.click()
    await rows.getByText(/数据绑定 · workspace_invalid_chart_binding/).waitFor()
    await rows.getByText(/局部修复 · 120 ms/).waitFor()
    assert.doesNotMatch(await rows.innerText(), /复核交付|需求清单核对结果/)
    await rows.getByRole("button", { name: "请求信息 " + trace.requestId.slice(0, 8) }).first().click()
    await page.getByText(/局部修复 1 次 · 完整重提 0 次 · 修复期间调用 1 次 · 输入 40 \/ 输出 9 Token/).waitFor()
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await rows.waitFor({ state: "hidden" })
}

async function checkVirtualConsole(page, endpoint, viewport, data, workspaceId, open) {
    // Stress the rendering boundary independently of model output and request budgets.
    const sample = data.items.find(row => row.kind === "ai")
    const items = Array.from({ length: 25 }, (_, index) => ({
        ...sample, traceId: crypto.randomUUID(), requestId: crypto.randomUUID(), workspaceId,
        surface: "edit", startedAt: sample.startedAt - index * 410, elapsedMs: 1200,
        events: Array.from({ length: 96 }, (_, at) => ({ ...sample.events[at % sample.events.length], at: at * 10 })),
    }))
    await page.route(endpoint + "**", route => route.fulfill({ json: { ...data, items } }), { times: 1 })
    await page.setViewportSize({ width: 1366, height: 768 })
    await open.click()
    const expected = items.toReversed().flatMap(item => [0, ...item.events.map(e => e.at), item.elapsedMs].map(offset => ({
        time: item.startedAt + offset, request: "#" + item.requestId.slice(0, 8),
    }))).sort((a, b) => a.time - b.time)
    await page.getByText("25 次请求 · 2450 行").waitFor()
    let peak = 0
    for (const width of [1366, 375, 320]) {
        await page.setViewportSize({ width, height: width === 320 ? 568 : 768 })
        await checkConsoleLayout(page.getByRole("dialog"))
        await page.waitForFunction(() => {
            const el = document.querySelector('[aria-label="日志控制台"]')
            return el.scrollHeight - el.scrollTop - el.clientHeight <= 2
        })
        for (const position of ["end", "middle", "start", "end"]) {
            await viewport.evaluate((el, target) => {
                el.scrollTop = target === "start" ? 0 : target === "end" ? el.scrollHeight : el.scrollHeight / 2
            }, position)
            await page.waitForFunction(target => {
                const el = document.querySelector('[aria-label="日志控制台"]')
                const rows = el.querySelectorAll("li")
                if (!rows.length) return false
                const start = Number(rows[0].getAttribute("aria-posinset"))
                const last = Number(rows[rows.length - 1].getAttribute("aria-posinset"))
                return target === "start" ? start === 1 : target === "end" ? last === 2450 : start > 100 && last < 2400
            }, position)
            const count = await viewport.evaluate(async (el, expected) => {
                for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame)
                const rendered = [...el.querySelectorAll("li")]
                const box = el.getBoundingClientRect()
                const rects = rendered.map(item => item.getBoundingClientRect())
                const stamps = rendered.map(item => Date.parse(item.querySelector("time").dateTime))
                rendered.forEach((item, index) => {
                    const entry = expected[Number(item.getAttribute("aria-posinset")) - 1]
                    if (stamps[index] !== entry.time || !item.innerText.includes(entry.request))
                        throw Error("Missing or misattributed request on interleaved timeline")
                })
                if (stamps.some((time, i) => i && time < stamps[i - 1])) throw Error("Out of order console lines")
                if (el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1) throw Error("Log overflow")
                if (rects[0].top > box.top + 1 || rects.at(-1).bottom < box.bottom - 1) throw Error("Blank viewport")
                if (rects.some((r, i) => i && Math.abs(r.top - rects[i - 1].bottom) > 1)) throw Error("Log gap or overlap")
                return rendered.length
            }, expected)
            assert.ok(count > 0 && count < 70, "Only the window and its buffer should be mounted")
            peak = Math.max(peak, count)
        }
    }
    console.log("2450 interleaved lines, peak mounted at sampled offsets:", peak)
}
