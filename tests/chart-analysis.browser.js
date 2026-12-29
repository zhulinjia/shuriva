import { grantFixture } from "./fixtures/browser-access.js"
import { createChartSource } from "./fixtures/chart-source.js"
import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function chartAnalysis(page, origin) {
    const { headers, post, source } = await createChartSource(page, origin)
    await grantFixture(page, origin, source.id)
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "payments", limit: 100 }
    const states = {
        ...base, id: "states", fields: ["state", "attempts"], sql: "SELECT state, COUNT(payment_id) AS attempts FROM payments GROUP BY state ORDER BY attempts ASC",
        annotations: { dimensions: ["state"], measures: [{ fn: "count", field: "payment_id", as: "attempts" }] },
    }
    const daily = {
        ...base, id: "daily", fields: ["period", "total"], timeAxis: { field: "paid_at", as: "period", unit: "day" },
        sql: "SELECT DATE(paid_at) AS period, SUM(amount) AS total FROM payments WHERE state = :state GROUP BY DATE(paid_at) ORDER BY period",
        parameters: { state: "PAID" }, annotations: { dimensions: ["period"], measures: [{ fn: "sum", field: "amount", as: "total" }] },
    }
    const queries = [
        daily, states, { ...states, id: "limited", limit: 1 },
        { ...base, id: "raw", fields: ["payment_id", "amount"], identity: "payment_id", sql: "SELECT payment_id, amount FROM payments ORDER BY payment_id" },
    ]
    const day = { unit: "day", range: { type: "fixed", from: "2026-05-02", to: "2026-05-02" } }
    const amounts = {
        type: "chart", chartType: "line", queryId: "daily", xField: "period", yField: "total",
    }
    const comparison = { ...amounts, id: "comparison", title: "上期比较", time: day, analysis: { comparison: "previous" } }
    const trend = {
        ...amounts, id: "trend", title: "成功金额", time: { ...day, range: { ...day.range, from: "2026-05-01" } },
        analysis: { cumulative: true, movingAverage: 2, summary: true, target: 2000, warning: 1200 },
    }
    const ranked = {
        id: "ranked", type: "chart", title: "状态排名", chartType: "horizontalBar", queryId: "states",
        xField: "state", yField: "attempts", analysis: { top: 1, share: true, summary: true },
    }
    const raw = {
        id: "raw", type: "chart", title: "申请异常", chartType: "bar", queryId: "raw",
        xField: "payment_id", yField: "amount", analysis: { anomaly: true, anomalyMultiplier: 1.25, warning: 8000, warningOperator: "gt" },
    }
    const components = [
        comparison, trend, ranked, raw,
        { ...comparison, id: "year", title: "去年比较", analysis: { comparison: "year" } },
        { ...trend, id: "gap", title: "缺口之后", time: { ...day, range: { ...day.range, from: "2026-04-30" }, fill: "gap" } },
        { ...ranked, id: "limited", title: "截断结果", queryId: "limited" },
    ]
    const initial = { version: 2, title: "金额分析", queries, components }
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    const endpoint = workspace + "/query"
    for (const invalid of [
        { ...comparison, time: { unit: "day" } },
        { ...comparison, time: { ...day, anchor: 1777809600000 } },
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
        const range = params.chart?.range
        if (componentId !== id || !range) return false
        return date === "yesterday" ? range.type === "calendar" && range.offset === -1 && range.unit === "day"
            : range.from === date && range.to === date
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
    assert.match(await headline(compare).innerText(), /2026-05-02 较上期 2026-05-01 · 0\.7272/)
    await headline(compare).click()
    assert.match(await compare.locator("[data-chart-trend] p").innerText(), /1900.*1100.*绝对值/)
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
    await tip(compare).getByText(/较上期 0\.7272/).waitFor()
    assert.match(await tip(compare).innerText(), /上期 · 1100/)
    assert.match(await tip(compare).innerText(), /total · 1900/)
    await setAutoRefresh(page, compare, 30)
    const refreshes = []
    const interruptPrevious = async (route) => {
        const { componentId, params } = route.request().postDataJSON()
        refreshes.push([componentId, params.chart?.range?.from])
        if (params.chart?.range?.from === "2026-05-01") return route.fulfill({ status: 503, json: { error: "暂时无法查询" } })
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
        const period = params.chart.range.from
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
    assert.match(await headline(compare).innerText(), /较上期.*1\.4/)

    const grain = compare.getByLabel("时间粒度", { exact: true })
    const [hourly, baseline] = await Promise.all([
        read("comparison", "2026-05-02"), read("comparison", "2026-05-01"), grain.selectOption("hour"),
    ])
    assert.equal(hourly.request().postDataJSON().params.chart.unit, "hour")
    assert.equal(baseline.request().postDataJSON().params.chart.unit, "hour")
    await compare.getByRole("button", { name: "上期", exact: true }).waitFor()
    await surface(compare).focus()
    await tip(compare).getByText(/较上期 0\.7272/).waitFor()
    await grain.selectOption("day")
    await compare.getByRole("button", { name: "上期", exact: true }).waitFor()
    await range.selectOption("all")
    await compare.getByText(/对比已暂停/).waitFor()
    assert.equal(await compare.getByRole("button", { name: "上期", exact: true }).count(), 0)
    assert.equal(await headline(compare).count(), 0)
    await checkPrecisePeriods(page, compare, endpoint, range)
    await Promise.all([read("comparison", "yesterday"), read("comparison", "2026-05-01"), range.selectOption({ label: "昨天" })])
    await surface(compare).focus()
    await tip(compare).getByText(/较上期 0\.7272/).waitFor()
    const lastYear = region("去年比较")
    await surface(lastYear).focus()
    await tip(lastYear).getByText(/上年同期 · 无记录/).waitFor()
    assert.doesNotMatch(await tip(lastYear).innerText(), /%|NaN|Infinity/)

    assert.match(await headline(lastYear).innerText(), /2025-05-02.*数据不完整/)
    await summary(total).waitFor()
    assert.match(await headline(total).innerText(), /首尾变化 0\.7272/)
    assert.match(await summary(total).innerText(), /最高.*1900.*最低.*1100.*平均.*1500/s)
    assert.equal(await total.locator(".recharts-reference-line-line").count(), 3)
    await surface(total).focus()
    await tip(total).getByText(/低于预警线/).waitFor()
    await surface(total).press("ArrowRight")
    await tip(total).getByText(/累计 · 3000/).waitFor()
    assert.match(await tip(total).innerText(), /2 期移动平均 · 1500/)
    const gap = region("缺口之后")
    await gap.getByText(/缺少 1 个时段/).waitFor()
    assert.match(await headline(gap).innerText(), /缺少实测值/)
    await surface(gap).focus()
    await surface(gap).press("ArrowRight")
    await surface(gap).press("ArrowRight")
    await tip(gap).getByText(/2026-05-02/).waitFor()
    assert.match(await tip(gap).innerText(), /累计 · —/)
    assert.match(await tip(gap).innerText(), /2 期移动平均 · 1500/)

    // The least frequent state is first in SQL. Ranking must keep the larger state and its original denominator.
    await surface(ranking).focus()
    assert.match(await tip(ranking).innerText(), /PAID[\s\S]*0\.8/)
    assert.equal(await ranking.locator(".recharts-bar-rectangle path").count(), 1)
    assert.match(await summary(ranking).innerText(), /最高.*4.*最低.*1.*平均.*2\.5/s)
    const partial = region("截断结果")
    await partial.getByText(/数据范围不完整/).first().waitFor()
    assert.equal(await summary(partial).count(), 0)
    await surface(partial).focus()
    assert.doesNotMatch(await tip(partial).innerText(), /%|占比/)
    const anomaly = region(raw.title)
    await anomaly.getByText(/1\.25 倍四分位距/).waitFor()
    await anomaly.locator(".recharts-bar-rectangle path").nth(2).hover()
    await tip(anomaly).getByText(/异常值/).waitFor()
    await tip(anomaly).getByText(/高于预警线/).waitFor()
    assert.match(await tip(anomaly).innerText(), /9000/)
    await anomaly.getByRole("button", { name: "更多图表操作" }).click()
    await page.getByRole("button", { name: "图表设置", exact: true }).click()
    const settings = page.getByRole("dialog", { name: "图表设置", exact: true })
    const direction = settings.getByLabel("预警方向", { exact: true })
    const multiplier = settings.getByLabel("四分位距倍数", { exact: true })
    assert.equal(await direction.inputValue(), "gt")
    assert.equal(await multiplier.inputValue(), "1.25")
    await direction.selectOption("lt")
    await multiplier.fill("2.5")
    await settings.getByLabel("预警值", { exact: true }).fill("")
    await settings.getByRole("checkbox", { name: "标出异常值" }).click()
    await direction.waitFor({ state: "detached" })
    await multiplier.waitFor({ state: "detached" })
    await settings.getByRole("button", { name: "取消", exact: true }).click()
    await settings.waitFor({ state: "hidden" })
    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, saved.revision)
    assert.deepEqual(after.document, saved.document)
    await checkAdaptive(page, origin, post, source.id)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
}

async function checkAdaptive(page, origin, post, datasourceId) {
    const range = { type: "rolling", unit: "minute", count: 30 }
    const workspace = await post("/api/workspaces", {
        version: 2, title: "自适应趋势",
        queries: [{
            id: "recent",
            datasourceId,
            table: "minute_events",
            limit: 100,
            fields: ["period", "events"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT DATE(occurred_at) AS period, COUNT(id) AS events FROM minute_events GROUP BY DATE(occurred_at) ORDER BY period ASC",
            timeAxis: { field: "occurred_at", as: "period", unit: "day" },
            annotations: { measures: [{ fn: "count", field: "id", as: "events" }], dimensions: ["period"] },
        }],
        components: [{
            type: "chart", chartType: "line", id: "minutes", queryId: "recent", title: "操作趋势",
            xField: "period", yField: "events", time: { range }, analysis: { comparison: "previous" },
        }],
    })
    const endpoint = origin + "/api/workspaces/" + workspace.id + "/query"
    const chart = page.getByRole("region", { name: "操作趋势", exact: true })
    const grain = chart.getByLabel("时间粒度", { exact: true })
    const button = name => chart.getByRole("button", { name, exact: true })
    const reads = []
    const track = request => {
        if (request.url() === endpoint) reads.push(request.postDataJSON().params.chart)
    }
    const response = mode => page.waitForResponse(r => r.url() === endpoint && r.request().postDataJSON().params.chart.compare === mode)
    async function checked(action, expected) {
        const [current, previous] = await Promise.all([response(undefined), response("previous"), action()])
        assert.ok(current.ok(), await current.text())
        assert.ok(previous.ok(), await previous.text())
        const { rows, calendar } = await current.json()
        await button("上期").waitFor()
        const request = current.request().postDataJSON().params.chart
        const { targetPoints, ...primary } = request
        assert.deepEqual(primary, { range, ...expected })
        if (!expected?.unit) assert.ok(Number.isInteger(targetPoints))
        else assert.equal(targetPoints, undefined)
        assert.deepEqual(reads.splice(0), [request, { ...primary, anchor: calendar.anchor, unit: calendar.unit, compare: "previous" }])
        return { rows, calendar, targetPoints, previous: (await previous.json()).rows }
    }
    await page.setViewportSize({ width: 600, height: 780 })
    page.on("request", track)
    const current = await checked(() => page.goto(origin + "/community?workspace=" + workspace.id))
    const { anchor, unit, keys } = current.calendar
    assert.equal(unit, "minute")
    assert.equal(keys.length, 30)
    assert.equal(await grain.inputValue(), "auto")
    assert.match(await grain.locator("option:checked").textContent(), /自动.*分钟/)
    assert.deepEqual(current.rows.map(row => row.events), [2, 1])
    assert.deepEqual(current.previous.map(row => row.events), [1, 1])
    const ticks = chart.locator(".recharts-cartesian-axis-tick-value")
    await ticks.first().waitFor()
    // Without an explicit script, even intraday ticks retain the complete query key.
    const checkKeys = async expected => {
        const labels = await ticks.allTextContents()
        assert.ok(labels.some(label => expected.includes(label)), JSON.stringify(labels))
        assert.ok(!labels.some(label => /^\d\d:/.test(label)))
    }
    await checkKeys(keys)
    await button("更多图表操作").click()
    await page.getByLabel("选择数据点", { exact: true }).selectOption("0")
    await page.keyboard.press("Escape")
    const drill = await checked(() => button("下钻到秒").click(), { unit: "second", anchor, clip: { key: keys[0], unit } })
    assert.equal(drill.calendar.keys.length, 60)
    assert.deepEqual(drill.rows.map(row => row.period), ["2026-05-03 11:30:01", "2026-05-03 11:30:49"])
    assert.deepEqual(drill.previous.map(row => row.period), ["2026-05-03 11:30:01"])
    await ticks.first().waitFor()
    await checkKeys(drill.calendar.keys)
    await checked(() => button("返回上一级").click(), { anchor })
    assert.equal(await grain.inputValue(), "auto")
    const manual = await checked(() => grain.selectOption("5m"), { unit: "5m" })
    assert.equal(manual.calendar.keys.length, 6)
    const restored = await checked(() => grain.selectOption("auto"))
    assert.equal(restored.calendar.unit, "minute")
    await button("图表全屏").click()
    const wider = await checked(() => page.setViewportSize({ width: 1800, height: 920 }))
    assert.ok(wider.targetPoints > restored.targetPoints)
    assert.equal(wider.calendar.unit, "30s")
    assert.equal(wider.calendar.keys.length, 60)
    assert.deepEqual(wider.rows.map(row => row.events), [1, 1, 1])
    const narrow = await checked(() => page.setViewportSize({ width: 375, height: 740 }))
    assert.equal(narrow.calendar.unit, "minute")
    await button("退出图表全屏").click()
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    page.off("request", track)
}

async function checkPrecisePeriods(page, chart, endpoint, range) {
    const recent = { type: "rolling", unit: "hour", count: 36 }
    const requests = []
    const track = request => {
        if (request.url() !== endpoint) return
        const { componentId, params } = request.postDataJSON()
        if (componentId === "comparison" && params.chart?.range?.type === "rolling") requests.push(params.chart)
    }
    const response = compare => page.waitForResponse(r => {
        if (r.url() !== endpoint) return false
        const { componentId, params } = r.request().postDataJSON()
        return componentId === "comparison" && params.chart?.range?.type === "rolling" && params.chart.compare === compare
    })
    const button = name => chart.getByRole("button", { name, exact: true })
    async function checked(action, params) {
        const [main, prior] = await Promise.all([response(undefined), response("previous"), action()])
        assert.ok(main.ok(), await main.text())
        assert.ok(prior.ok(), await prior.text())
        const { calendar } = await main.json()
        assert.ok(Number.isInteger(calendar.anchor))
        assert.ok(calendar.interval.end > calendar.interval.start)
        assert.ok((await prior.json()).calendar.matches.some(({ period }) => /\d\d:\d\d/.test(period)))
        await button("上期").waitFor()
        const primary = { unit: "day", range: recent, ...params }
        assert.deepEqual(requests.splice(0), [primary, { ...primary, anchor: calendar.anchor, compare: "previous" }])
        return calendar
    }
    page.on("request", track)
    await range.selectOption("rolling")
    await page.getByLabel("最近时长", { exact: true }).fill("36")
    await checked(() => page.getByRole("button", { name: "应用区间", exact: true }).click())
    await chart.getByText(/2026-05-02 00:00 至 2026-05-03 12:00/).first().waitFor()
    const current = await checked(() => button("立即刷新").click())
    await button("更多图表操作").click()
    await page.getByLabel("选择数据点", { exact: true }).selectOption("0")
    await page.keyboard.press("Escape")
    const clip = { from: current.from, to: current.from }
    await checked(() => button("下钻到小时").click(), { unit: "hour", anchor: current.anchor, clip })
    await checked(() => button("返回上一级").click(), { anchor: current.anchor })
    await checked(() => button("立即刷新").click())
    page.off("request", track)
}
