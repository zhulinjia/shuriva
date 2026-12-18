import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function chartAnalysis(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "支付验收库", engine: "sqlite", config: { path: paymentPath } })
    const base = { datasourceId: source.id, table: "payments", limit: 100 }
    const states = {
        ...base, id: "states", fields: ["state", "attempts"], groupBy: ["state"],
        aggregates: [{ fn: "count", field: "payment_id", as: "attempts" }], orderBy: { field: "attempts", direction: "asc" },
    }
    const daily = {
        ...base, id: "daily", fields: ["period", "total"], groupBy: ["period"],
        timeBucket: { field: "paid_at", as: "period", unit: "day" },
        filters: [{ field: "state", operator: "eq", value: "PAID" }],
        aggregates: [{ fn: "sum", field: "amount", as: "total" }], orderBy: { field: "period", direction: "asc" },
    }
    const queries = [
        daily, states, { ...states, id: "limited", limit: 1 },
        { ...base, id: "raw", fields: ["payment_id", "amount"], orderBy: { field: "payment_id", direction: "asc" } },
    ]
    const day = { range: "custom", unit: "day", from: "2026-05-02", to: "2026-05-02" }
    const amounts = {
        type: "chart", chartType: "line", queryId: "daily", xField: "period", yField: "total",
        valueFormat: { format: "currency", scale: "cents", currency: "CNY" },
    }
    const comparison = { ...amounts, id: "comparison", title: "上期比较", time: day, analysis: { comparison: "previous" } }
    const trend = {
        ...amounts, id: "trend", title: "成功金额", time: { ...day, from: "2026-05-01" },
        analysis: { cumulative: true, movingAverage: 2, summary: true, target: 2000, warning: 1200 },
    }
    const ranked = {
        id: "ranked", type: "chart", title: "状态排名", chartType: "horizontalBar", queryId: "states",
        xField: "state", yField: "attempts", analysis: { top: 1, share: true, summary: true },
    }
    const raw = {
        id: "raw", type: "chart", title: "申请异常", chartType: "bar", queryId: "raw",
        xField: "payment_id", yField: "amount", analysis: { anomaly: true },
    }
    const components = [
        comparison, trend, ranked, raw,
        { ...comparison, id: "year", title: "去年比较", analysis: { comparison: "year" } },
        { ...trend, id: "gap", title: "缺口之后", time: { ...day, from: "2026-04-30", fill: "gap" } },
        { ...ranked, id: "limited", title: "截断结果", queryId: "limited" },
    ]
    const initial = { version: 2, title: "金额分析", queries, components }
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    const endpoint = workspace + "/query"
    for (const invalid of [
        { ...comparison, time: { range: "all" } },
        { ...comparison, time: { ...day, unit: "hour" } },
        { ...trend, analysis: { movingAverage: 2, top: 1 } },
        { ...raw, analysis: { share: true } },
        { ...raw, analysis: { movingAverage: 2 } },
        { ...ranked, chartType: "pie" },
    ]) {
        const changed = components.map((chart) => chart.id === invalid.id ? invalid : chart)
        const response = await page.request.put(workspace, {
            headers, data: { revision: saved.revision, document: { ...initial, components: changed } },
        })
        assert.equal(response.status(), 400, JSON.stringify(invalid.analysis))
    }

    const errors = []
    const writes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.method() === "PUT" || request.url() === origin + "/api/assistant/turns") writes.push(request.url())
    })
    const read = (id, date) => page.waitForResponse((response) => {
        if (response.url() !== endpoint) return false
        const { componentId, params } = response.request().postDataJSON()
        return componentId === id && params.chart?.from === date && params.chart.to === date
    })
    const region = (name) => page.getByRole("region", { name, exact: true })
    const plot = (chart) => chart.locator("[data-chart]")
    const surface = (chart) => plot(chart).getByRole("application")
    const tip = (chart) => plot(chart).getByRole("status")
    const summary = (chart) => chart.locator("[data-analysis-summary]")
    const compare = region(comparison.title)
    const total = region(trend.title)
    const ranking = region(ranked.title)
    const range = compare.getByLabel("时间范围", { exact: true })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.clock.install({ time: new Date("2026-05-03T12:00:00") })
    const [current, previous, year] = await Promise.all([
        read("comparison", "2026-05-02"), read("comparison", "2026-05-01"), read("year", "2025-05-02"),
        page.goto(origin + "/community?workspace=" + saved.id),
    ])
    // The failed 9000-cent payment is excluded in both windows. Only 1100 and 1900 cents enter the comparison.
    assert.deepEqual((await current.json()).rows, [{ period: "2026-05-02", total: 1900 }])
    assert.deepEqual((await previous.json()).rows, [{ period: "2026-05-01", total: 1100 }])
    assert.deepEqual((await year.json()).rows, [])
    const headline = chart => chart.locator("[data-chart-trend] summary")
    await headline(compare).waitFor()
    assert.match(await headline(compare).innerText(), /2026-05-02 较上期 2026-05-01 · \+72.73%/)
    await headline(compare).click()
    assert.match(await compare.locator("[data-chart-trend] p").innerText(), /¥19.00.*¥11.00.*绝对值/)
    await headline(compare).click()
    const details = page.getByRole("dialog", { name: "查询详情" })
    for (const [control, response] of [
        [compare.getByRole("button", { name: "SQL 查询详情" }), current],
        [details.getByRole("tab", { name: "对比时段" }), previous],
    ]) {
        const [inspected] = await Promise.all([page.waitForResponse(origin + "/api/workspaces/query-details"), control.click()])
        assert.equal(inspected.status(), 200)
        assert.deepEqual(inspected.request().postDataJSON().params, response.request().postDataJSON().params)
        const template = (await inspected.json()).sql
        assert.match(template, /GROUP BY/)
        assert.doesNotMatch(template, /2026-05/)
        await details.getByText(template, { exact: true }).waitFor()
    }
    await page.keyboard.press("Escape")
    await details.waitFor({ state: "hidden" })
    await surface(compare).focus()
    await tip(compare).getByText(/较上期 \+72\.73%/).waitFor()
    assert.match(await tip(compare).innerText(), /上期 · ¥11\.00/)
    assert.match(await tip(compare).innerText(), /total · ¥19\.00/)
    await setAutoRefresh(page, compare, 30)
    const refreshes = []
    const interruptPrevious = async (route) => {
        const { componentId, params } = route.request().postDataJSON()
        refreshes.push([componentId, params.chart?.from])
        if (params.chart?.from === "2026-05-01") return route.fulfill({ status: 503, json: { error: "暂时无法查询" } })
        return route.continue()
    }
    await page.route(endpoint, interruptPrevious)
    await Promise.all([read("comparison", "2026-05-02"), read("comparison", "2026-05-01"), page.clock.fastForward(31_000)])
    await page.unroute(endpoint, interruptPrevious)
    assert.deepEqual(refreshes.sort(), [["comparison", "2026-05-01"], ["comparison", "2026-05-02"]])
    const retry = compare.getByRole("button", { name: "重试对比时段" })
    await retry.waitFor()
    await Promise.all([read("comparison", "2026-05-01"), retry.click()])
    await compare.getByRole("button", { name: "上期", exact: true }).waitFor()
    await setAutoRefresh(page, compare, 0)

    // The baseline arrives first. Never compare it with the previous refresh's 1900 cents.
    const releaseCurrent = Promise.withResolvers()
    const delayedCurrent = async route => {
        const { componentId, params } = route.request().postDataJSON()
        if (componentId !== "comparison") return route.continue()
        const period = params.chart.from
        const isCurrent = period === "2026-05-02"
        if (isCurrent) await releaseCurrent.promise
        return route.fulfill({ json: { rows: [{ period, total: isCurrent ? 2400 : 1000 }], hasMore: false } })
    }
    await page.route(endpoint, delayedCurrent)
    const latest = read("comparison", "2026-05-02")
    try {
        const [baseline] = await Promise.all([read("comparison", "2026-05-01"),
            compare.getByRole("button", { name: "立即刷新" }).click()])
        await baseline.finished()
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        await compare.getByText(/正在查询对比时段/).waitFor()
        assert.equal(await headline(compare).count(), 0)
        assert.equal(await compare.getByRole("button", { name: "上期", exact: true }).count(), 0)
    } finally {
        releaseCurrent.resolve()
        // Removing the last route resumes outstanding requests, so wait for the delayed response first.
        await (await latest).finished()
        await page.unroute(endpoint, delayedCurrent)
    }
    await headline(compare).waitFor()
    assert.match(await headline(compare).innerText(), /较上期.*\+140\.00%/)

    const grain = compare.getByLabel("时间粒度", { exact: true })
    await grain.selectOption("hour")
    await compare.getByText(/对比已暂停/).waitFor()
    await grain.selectOption("day")
    await compare.getByRole("button", { name: "上期", exact: true }).waitFor()
    await range.selectOption("all")
    await compare.getByText(/对比已暂停/).waitFor()
    assert.equal(await compare.getByRole("button", { name: "上期", exact: true }).count(), 0)
    assert.equal(await headline(compare).count(), 0)
    await Promise.all([read("comparison", "2026-05-02"), read("comparison", "2026-05-01"), range.selectOption("yesterday")])
    await surface(compare).focus()
    await tip(compare).getByText(/较上期 \+72\.73%/).waitFor()
    const lastYear = region("去年比较")
    await surface(lastYear).focus()
    await tip(lastYear).getByText(/上年同期 · 无记录/).waitFor()
    assert.doesNotMatch(await tip(lastYear).innerText(), /%|NaN|Infinity/)

    assert.match(await headline(lastYear).innerText(), /2025-05-02.*数据不完整/)
    await summary(total).waitFor()
    assert.match(await headline(total).innerText(), /首尾变化 \+72.73%/)
    assert.match(await summary(total).innerText(), /最高.*¥19\.00.*最低.*¥11\.00.*平均.*¥15\.00/s)
    assert.equal(await total.locator(".recharts-reference-line-line").count(), 3)
    await surface(total).focus()
    await tip(total).getByText(/低于预警线/).waitFor()
    await surface(total).press("ArrowRight")
    await tip(total).getByText(/累计 · ¥30\.00/).waitFor()
    assert.match(await tip(total).innerText(), /2 期移动平均 · ¥15\.00/)
    const gap = region("缺口之后")
    await gap.getByText(/缺少 1 个时段/).waitFor()
    assert.match(await headline(gap).innerText(), /缺少实测值/)
    await surface(gap).focus()
    await surface(gap).press("ArrowRight")
    await surface(gap).press("ArrowRight")
    await tip(gap).getByText(/2026-05-02/).waitFor()
    assert.match(await tip(gap).innerText(), /累计 · —/)
    assert.match(await tip(gap).innerText(), /2 期移动平均 · ¥15\.00/)

    // The least frequent state is first in SQL. Ranking must keep the larger state and its original denominator.
    await surface(ranking).focus()
    assert.match(await tip(ranking).innerText(), /PAID[\s\S]*80(?:\.0+)?%/)
    assert.equal(await ranking.locator(".recharts-bar-rectangle path").count(), 1)
    assert.match(await summary(ranking).innerText(), /最高.*4.*最低.*1.*平均.*2\.5/s)
    const partial = region("截断结果")
    await partial.getByText(/数据范围不完整/).first().waitFor()
    assert.equal(await summary(partial).count(), 0)
    await surface(partial).focus()
    assert.doesNotMatch(await tip(partial).innerText(), /%|占比/)
    const anomaly = region(raw.title)
    await anomaly.locator(".recharts-bar-rectangle path").nth(2).hover()
    await tip(anomaly).getByText(/异常值/).waitFor()
    assert.match(await tip(anomaly).innerText(), /9000/)
    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, saved.revision)
    assert.deepEqual(after.document, saved.document)
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
}
