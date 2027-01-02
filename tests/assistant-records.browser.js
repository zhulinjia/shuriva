import { fixtureAccess } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

// The isolated fixture scripts model actions. All records come from the real SQLite adapter.
export default async function assistantRecords(page, origin) {
    await page.clock.install()
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { paymentPath } = await info()
    const created = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: "充值验收库", engine: "sqlite", config: { path: paymentPath } },
    })
    assert.ok(created.ok())
    const { id } = await created.json()
    const source = origin + "/api/datasources/" + id
    async function setScope(selected, explainState = true) {
        const { preferences, tables: schema } = await (await page.request.get(source + "/schema")).json()
        const access = fixtureAccess(schema)
        if (selected) access.tables = access.tables.filter(t => t.name === "payments").map(table => ({
            ...table, columns:table.columns.filter(c => selected.includes(c.name)),
        }))
        const tables = [{
            name: "payments", description: "充值流水",
            columns: explainState ? [{ name: "state", description: "PAID 表示充值成功，WAITING 表示等待充值，FAILED 表示失败。" }] : [],
        }]
        const saved = await page.request.put(source + "/metadata", { headers, data: { ...preferences, tables, access } })
        assert.ok(saved.ok())
    }
    await setScope(undefined)

    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const table = page.getByRole("region", { name: "充值用户", exact: true })
    const chart = page.getByRole("region", { name: "每日充值金额（全部成功交易）", exact: true })
    const rows = table.getByRole("cell").filter({ hasNot: page.getByRole("checkbox") })
    const turns = []
    const previews = []
    const queries = []
    const writes = []
    const runtimeReports = []
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname
        if (path === "/api/assistant/turns") turns.push(request.postDataJSON())
        if (request.headers()["x-shuriva-page-info"] === "total") return
        if (path === "/api/workspaces/preview") previews.push(request.postDataJSON())
        else if (path.endsWith("/query")) queries.push(request.postDataJSON())
        else if (path.endsWith("/logs/runtime")) runtimeReports.push({ path, body: request.postDataJSON() })
        else if (path.startsWith("/api/workspaces") && request.method() !== "GET") writes.push(request.postDataJSON())
    })
    async function send(field, text, keyboard = false) {
        await field.fill(text)
        const response = page.waitForResponse(origin + "/api/assistant/turns")
        if (keyboard) await field.press("Enter")
        else await button("发送").click()
        const result = await response
        const body = await result.json()
        assert.ok(result.ok(), body.code)
        assert.doesNotMatch(JSON.stringify(body), /member-only-/)
        return body.blocks
    }
    async function start() {
        await page.goto(origin + "/community?workspace=new")
        await button("选择数据源").click()
        await page.getByLabel("选择 充值验收库").check()
        await button("确认选择").click()
    }
    let saved
    async function autosave(trigger) {
        const url = origin + "/api/workspaces" + (saved ? "/" + saved.id : "")
        const method = saved ? "PUT" : "POST"
        const pending = page.waitForResponse((r) => r.url() === url && r.request().method() === method)
        const before = writes.length
        await trigger()
        const response = await pending
        assert.ok(response.ok(), await response.text())
        const updated = await response.json()
        await page.getByText("已自动保存", { exact: true }).waitFor()
        await page.waitForURL(origin + "/community?workspace=" + updated.id)
        assert.equal(writes.length, before + 1)
        if (saved) {
            assert.equal(updated.id, saved.id)
            assert.equal(updated.revision, saved.revision + 1)
            assert.deepEqual(writes.at(-1), { revision: saved.revision, document: updated.document })
        } else {
            assert.deepEqual(writes.at(-1), { document: updated.document, initialDocument: previews[0].document })
            assert.deepEqual(updated.history, { undo: true, redo: false })
        }
        saved = updated
    }
    async function expectInView(locator) {
        await locator.waitFor()
        await page.waitForFunction((element) => {
            const rect = element.getBoundingClientRect()
            return rect.top >= 0 && rect.bottom <= window.innerHeight
                && element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        }, await locator.elementHandle(), { timeout: 3000 })
    }
    async function expectFiltered() {
        assert.match(saved.document.queries[0].sql,/HAVING SUM\(amount\) > :minimum/)
        assert.equal(saved.document.queries[0].parameters.minimum, 1000)
        await table.getByRole("cell", { name: "member-only-101" }).waitFor()
        assert.deepEqual(await rows.allTextContents(), ["member-only-101", "1500"])
        assert.equal(await table.count(), 1)
    }
    async function checkLineChart() {
        await chart.locator("path.recharts-line-curve").waitFor()
        await chart.getByText(/折线图.*paid_day.*daily_total/).waitFor()
        const plot = chart.locator("[data-chart]")
        const surface = plot.getByRole("application")
        await surface.getByText("2026-05-01", { exact: true }).waitFor()
        await surface.getByText("2026-05-02", { exact: true }).waitFor()
        assert.ok(await plot.evaluate((element) => {
            const bounds = element.getBoundingClientRect()
            return [...element.querySelectorAll("svg text")].every((label) => {
                const rect = label.getBoundingClientRect()
                return rect.left >= bounds.left && rect.right <= bounds.right
            })
        }), "The chart must not clip its axis labels")
        assert.equal(await chart.locator("details, table").count(), 0)
        await page.mouse.move(0, 0)
        await surface.focus()
        const tip = plot.getByRole("status")
        await tip.getByText("daily_total · 1100", { exact: true }).waitFor()
        await tip.getByText("2026-05-01", { exact: true }).waitFor()
        await surface.press("ArrowRight")
        await tip.getByText("daily_total · 1900", { exact: true }).waitFor()
        await tip.getByText("2026-05-02", { exact: true }).waitFor()
    }

    await page.setViewportSize({ width: 375, height: 667 })
    await page.emulateMedia({ reducedMotion: "reduce" })
    await start()
    await send(prompt, "查下数据表结构", true)
    await expectInView(page.getByRole("cell", { name: "user_id", exact: true }))
    assert.ok(await prompt.evaluate((field) => field === document.activeElement))
    assert.equal(previews.length, 0)

    // No manual table selection or preview step between a schema question and a live result.
    await send(prompt, "有哪些充值的人")
    await table.getByText("充值验收库 · payments").waitFor()
    await table.getByText(/按 user_id 分组/).waitFor()
    await expectInView(rows.first())
    await expectInView(button("下一页"))
    await expectInView(editor)
    await editor.fill("只看累计充值超过 1000 元的人")
    await expectInView(button("发送"))
    assert.equal(turns[1].continuation?.objectRef, undefined)
    assert.equal(await button("打开实时预览").count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    const first = ["member-only-101", "1500", "member-only-103", "500"]
    assert.deepEqual(await rows.allTextContents(), first)
    assert.equal(previews[0].componentId, "people")
    const { generationRequests } = await info()
    await page.setViewportSize({ width: 1280, height: 860 })
    await expectInView(button("下一页"))
    await button("下一页").click()
    await table.getByRole("cell", { name: "member-only-104" }).waitFor()
    assert.deepEqual(await rows.allTextContents(), ["member-only-104", "1000"])
    assert.equal(previews.at(-1).params.offset, 2)
    const readCount = previews.length
    const title = page.getByRole("heading", { level: 1 }).first()
    const previousTitle = await title.innerText()
    const titleInput = page.getByRole("textbox", { name: "工作台标题", exact: true })
    await button("修改工作台标题").click()
    await titleInput.fill("  ")
    assert.ok(await button("应用标题").isDisabled())
    await titleInput.press("Escape")
    assert.equal(await title.innerText(), previousTitle)
    assert.deepEqual(writes, [])
    for (const name of ["充值用户", "复核记录", previousTitle]) {
        await button("修改工作台标题").click()
        await titleInput.fill(name)
        await autosave(() => titleInput.press("Enter"))
        assert.equal(saved.document.title, name)
        assert.equal(await title.innerText(), name)
        await table.getByRole("cell", { name: "member-only-104" }).waitFor()
        assert.equal(await table.getByRole("heading", { name: "充值用户", exact: true }).count(), name === "充值用户" ? 0 : 1)
        assert.ok(await table.getByText("充值验收库 · payments").isVisible())
        assert.deepEqual(await rows.allTextContents(), ["member-only-104", "1000"])
        assert.equal(previews.length, readCount)
        assert.equal(queries.at(-1).revision, saved.revision)
        assert.equal(queries.at(-1).params.offset, 2)
        assert.equal((await info()).generationRequests, generationRequests)
    }
    await button("上一页").click()
    await table.getByRole("cell", { name: "member-only-101" }).waitFor()
    assert.deepEqual(await rows.allTextContents(), first)
    await table.getByRole("button", { name: "total", exact: true }).click()
    await table.getByRole("cell", { name: "member-only-104" }).waitFor()
    assert.deepEqual(await rows.allTextContents(), ["member-only-103", "500", "member-only-104", "1000"])
    assert.deepEqual(queries.at(-1).params.orderBy, { field: "total", direction: "asc" })
    assert.equal((await info()).generationRequests, generationRequests)

    // An outstanding page of the old query must never replace a follow-up result.
    await page.evaluate(() => {
        const fetch = window.fetch.bind(window)
        window.fetch = (input, options) => {
            if (!String(input).endsWith("/query") || JSON.parse(options.body).params.offset !== 2) {
                return fetch(input, options)
            }
            window.fetch = fetch
            const { signal } = options
            window.pageSignal = signal
            return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
        }
    })
    await button("下一页").click()
    await table.locator('table[aria-busy="true"] tbody[inert]').waitFor()
    const original = saved
    await autosave(() => send(editor, "只看累计充值超过 1000 元的人"))
    await expectFiltered()
    assert.ok(await page.evaluate(() => window.pageSignal.aborted))
    assert.equal(turns.at(-1).editor.kind, "saved")
    assert.equal(turns.at(-1).editor.revision, original.revision)
    assert.equal(turns.at(-1).editor.workspaceId, original.id)
    assert.deepEqual(turns.at(-1).editor.document, original.document)
    assert.deepEqual(turns.at(-1).editor.document, previews[0].document)
    assert.equal(queries.at(-1).revision, saved.revision)
    assert.equal(queries.at(-1).params.offset, 0)
    assert.equal(queries.at(-1).params.orderBy, undefined)
    const filteredDraft = saved.document

    const beforeDrill = previews.length
    const beforeDrillQueries = queries.length
    await send(editor, "从这张累计名单点开流水")
    await page.getByText(/无法从聚合结果直接下钻/).first().waitFor()
    await expectFiltered()
    assert.equal(previews.length, beforeDrill)
    assert.equal(queries.length, beforeDrillQueries)
    assert.deepEqual(turns.at(-1).editor.document, filteredDraft)

    // A separate query can return an empty table without overwriting the saved workspace.
    await send(editor, "有哪些等待充值的人")
    const separate = page.getByRole("dialog", { name: "新工作台 · 充值分析" })
    await separate.getByText("没有符合条件的数据。").waitFor()
    await separate.getByRole("button", { name: "返回原工作台" }).click()
    await expectFiltered()
    assert.equal(writes.length, 4)
    await autosave(async () => {
        await send(editor, "再加一个每日充值金额趋势图")
        const review = page.getByRole("dialog", { name: "确认工作台变更" })
        await review.waitFor()
        assert.equal(writes.length, 4)
        await review.getByRole("button", { name: "确认并保存" }).click()
    })
    await checkLineChart()
    await expectFiltered()
    assert.deepEqual(turns.at(-1).editor.document, filteredDraft)
    assert.deepEqual(saved.document.queries[0], filteredDraft.queries[0])
    assert.ok(queries.some((request) => request.revision === saved.revision && request.componentId === "trend"))
    assert.equal(writes.length, 5)
    await page.setViewportSize({ width: 390, height: 844 })
    await chart.scrollIntoViewIfNeeded()
    await page.waitForFunction(() => {
        const rect = document.querySelector("[data-chart] svg")?.getBoundingClientRect()
        return rect && rect.width > 150 && rect.left >= 0 && rect.right <= window.innerWidth
            && document.documentElement.scrollWidth <= window.innerWidth
    })
    await page.setViewportSize({ width: 1280, height: 860 })

    assert.equal(saved.document.title, "充值分析")
    assert.doesNotMatch(JSON.stringify(writes), /member-only-/)
    const beforeReopen = await info()
    await button("收起 AI").waitFor()
    await button("返回工作台列表").click()
    const queryCount = queries.length
    await page.getByRole("main").getByRole("button", { name: "充值分析", exact: true }).click()
    await expectFiltered()
    await checkLineChart()
    assert.equal((await info()).generationRequests, beforeReopen.generationRequests)
    assert.deepEqual(new Set(queries.slice(queryCount).map((request) => request.componentId)), new Set(["people", "trend"]))
    assert.ok(queries.slice(queryCount).every((request) => request.revision === saved.revision && !request.document))

    // Simulated transport error only. Retry must fetch the original SQLite chart without changing the table.
    const gate = Promise.withResolvers()
    await page.route(origin + "/api/workspaces/" + saved.id + "/query", async (route) => {
        await gate.promise
        return route.fulfill({ status: 503, json: { error: "测试用暂时离线" } })
    }, { times: 1 })
    const refresh = chart.getByRole("button", { name: "自动刷新", exact: true })
    assert.match(await refresh.getAttribute("title"), /上次更新 /)
    assert.equal(await refresh.innerText(), "")
    try {
        await setAutoRefresh(page, chart, 30)
        await page.clock.fastForward(31_000)
        await chart.locator('button[aria-label="自动刷新"][aria-busy="true"]').waitFor()
        assert.equal(await refresh.getAttribute("aria-busy"), "true")
        const started = queries.length
        await page.clock.fastForward(31_000)
        assert.equal(queries.length, started, "No overlapping refresh while the previous request is in flight")
    } finally {
        gate.resolve()
    }
    await chart.getByRole("alert").waitFor()
    await setAutoRefresh(page, chart, 0)
    await expectFiltered()
    await chart.getByRole("button", { name: "重试" }).click()
    await checkLineChart()
    assert.deepEqual(runtimeReports, [{
        path: "/api/workspaces/" + saved.id + "/logs/runtime",
        body: { revision: saved.revision, componentId: "trend", code: "auto_refresh_failure" },
    }])

    // An ordinary edit after reopening goes straight to the same workspace.
    await button("展开 AI").click()
    await autosave(() => send(editor, "把每日充值金额改为柱状图"))
    await chart.locator(".recharts-bar-rectangle path").first().waitFor()
    await expectFiltered()
    assert.equal(await button("保存修改").count(), 0)
    assert.deepEqual(await (await page.request.get(origin + "/api/workspaces/" + saved.id)).json(), saved)
    assert.equal(writes.length, 6)
    assert.doesNotMatch(JSON.stringify(writes), /member-only-/)

    // Unknown status values require clarification. Revoking a field must prevent the next unsaved page from loading.
    await setScope(undefined, false)
    await start()
    const beforeClarification = previews.length
    await send(prompt, "有哪些充值的人")
    await page.getByText(/字段「state」应取什么值/).waitFor()
    assert.equal(await page.getByText(/UNVERIFIED_GUESS/).count(), 0)
    assert.equal(previews.length, beforeClarification)
    const beforeAnswer = turns.length
    await send(prompt, "成功状态是 PAID")
    await rows.first().waitFor()
    assert.deepEqual(await rows.allTextContents(), first)
    assert.equal(turns.length, beforeAnswer + 1, "The answer must produce a draft in one user turn")
    const answer = turns.at(-1)
    assert.equal(answer.instruction, "成功状态是 PAID")
    assert.ok(answer.dialogueRef)
    assert.equal(answer.continuation, undefined)
    await setScope(["state", "user_id"])
    const next = page.waitForResponse(origin + "/api/workspaces/preview")
    await button("下一页").click()
    const denied = await next
    assert.ok([400, 403, 409].includes(denied.status()), `预期未授权查询被拒绝，实际状态为 ${denied.status()}`)
    assert.equal((await denied.json()).rows, undefined)
    await table.getByRole("alert").waitFor()
    assert.equal(await page.getByText(/member-only-/).count(), 0)
    assert.doesNotMatch(JSON.stringify(turns), /member-only-/)
    assert.deepEqual(errors, [])
}
