import { grantFixture } from "./fixtures/browser-access.js"
import { createChartSource } from "./fixtures/chart-source.js"
import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function chartSettings(page, origin) {
    const { post, source } = await createChartSource(page, origin)
    await grantFixture(page, origin, source.id)
    const initial = {
        version: 3, title: "支付趋势",
        queries: [{
            id: "daily",
            datasourceId: source.id,
            table: "payments",
            fields: ["period", "total", "largest"],
            limit: 100,
            operation: { id: "data.query", version: 2 },
            sql: "SELECT DATE(paid_at) AS period, SUM(amount) AS total, MAX(amount) AS largest FROM payments GROUP BY DATE(paid_at) ORDER BY period ASC",
            timeAxis: { field: "paid_at", as: "period", unit: "day" },
            annotations: { measures: [{ fn: "sum", field: "amount", as: "total" }, { fn: "max", field: "amount", as: "largest" }], dimensions: ["period"] },
        }],
        components: [{
            id: "trend", type: "chart", title: "申请金额", queryId: "daily", chartType: "line",
            xField: "period", yField: "total", series: [{ field: "largest", label: "最大单笔" }],
        }],
    }
    const day = "2026-05-01"
    const hour = { range: { type: "fixed", from: day, to: day }, unit: "hour" }
    const preview = await post("/api/workspaces/preview", { document: initial, componentId: "trend", params: { chart: hour } })
    assert.deepEqual(preview.rows, [{ period: day + " 00:00:00", total: 10100, largest: 9000 }])
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    const read = () => page.request.get(workspace).then((response) => response.json())
    const isWrite = (request) => request.url() === workspace && request.method() === "PUT"
    const errors = []
    const reads = []
    const writes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url() === workspace + "/query") reads.push(request.postDataJSON().params)
        if (isWrite(request) || request.url() === origin + "/api/assistant/turns") writes.push(request.method())
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const region = (name) => page.getByRole("region", { name, exact: true })
    const before = region("申请金额")
    const after = region("每日申请金额")
    const type = page.getByLabel("切换图形", { exact: true })
    const dialog = page.getByRole("dialog", { name: "图表设置", exact: true })
    const field = (name) => dialog.getByLabel(name, { exact: true })
    const option = (name) => dialog.getByRole("checkbox", { name, exact: true })
    const more = () => button("更多图表操作").click()
    async function settings() {
        await more()
        await button("图表设置").click()
        await dialog.waitFor()
    }
    async function setTemporary(control, value) {
        await more()
        assert.equal(await page.getByLabel("刷新间隔", { exact: true }).count(), 0)
        await control.selectOption(value)
        if (await control.isVisible()) await page.keyboard.press("Escape")
        await control.waitFor({ state: "hidden" })
    }
    async function commit(name) {
        const [response] = await Promise.all([page.waitForResponse((response) => isWrite(response.request())), button(name).click()])
        assert.equal(response.status(), 200, await response.text())
        const updated = await response.json()
        assert.deepEqual(updated.document.queries, saved.document.queries)
        return updated
    }
    async function choosePoint(label) {
        await more()
        await page.getByLabel("选择数据点", { exact: true }).selectOption({ label })
        await page.keyboard.press("Escape")
    }
    async function navigate(name, params) {
        const [response] = await Promise.all([page.waitForResponse(workspace + "/query"), button(name).click()])
        assert.ok(response.ok(), await response.text())
        const request = response.request().postDataJSON()
        assert.equal(request.componentId, "trend")
        assert.deepEqual(request.params.chart, params)
        return response.json()
    }
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.clock.install({ time: new Date("2026-05-03T12:00:00") })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await before.locator("path.recharts-line-curve").nth(1).waitFor()
    await choosePoint(day)
    assert.deepEqual((await navigate("下钻到小时", hour)).rows, preview.rows)
    await navigate("返回上一级", { unit: "day" })
    await before.locator("path.recharts-line-curve").nth(1).waitFor()
    await setTemporary(type, "bar")
    const bars = before.locator(".recharts-bar-rectangle path")
    await bars.nth(3).waitFor()
    await button("图表全屏").click()
    await button("退出图表全屏").waitFor()
    const full = await before.boundingBox()
    assert.equal(full.width, 1366)
    assert.equal(full.height, 768)
    await page.keyboard.press("Escape")
    await button("图表全屏").waitFor()
    await bars.nth(3).waitFor()

    await setAutoRefresh(page, before, 30)
    const initialReads = reads.length
    const refresh = page.waitForResponse(workspace + "/query")
    await page.clock.fastForward(31_000)
    assert.ok((await refresh).ok())
    assert.equal(reads.length, initialReads + 1)
    await settings()
    await field("图表标题").fill("取消的标题")
    await page.clock.fastForward(31_000)
    assert.equal(reads.length, initialReads + 1, "Refreshing must pause during settings edits")
    await dialog.getByRole("button", { name: "取消", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await bars.nth(3).waitFor()
    await setAutoRefresh(page, before, 0)
    await page.clock.fastForward(61_000)
    assert.equal(reads.length, initialReads + 1)
    assert.deepEqual(writes, [])
    assert.deepEqual((await read()).document, saved.document)

    await page.reload()
    await before.locator("path.recharts-line-curve").nth(1).waitFor()
    await settings()
    assert.equal(await field("图表标题").inputValue(), "申请金额")
    assert.equal(await field("图表类型").inputValue(), "line")
    await field("图表标题").fill("每日申请金额")
    await field("图表类型").selectOption("area")
    await field("横轴标题").fill("申请日")
    await field("纵轴标题").fill("支付金额")
    assert.equal(await field("单位").count(), 0)
    await field("图表高度").fill("601")
    await button("应用设置").click()
    await dialog.getByRole("alert").filter({ hasText: /180 到 600/ }).waitFor()
    assert.equal(await field("图表标题").inputValue(), "每日申请金额")
    await field("图表高度").fill("320")
    await field("调色板").selectOption("warm")
    await option("显示图例").uncheck()
    await option("显示网格").uncheck()
    await option("平滑曲线").check()
    await option("数据标签").check()
    await field("默认时间范围").selectOption({ label: "最近 7 天" })
    assert.equal(await field("默认时间粒度").inputValue(), "auto")
    await field("缺失时段").selectOption("zero")
    await field("total 显示名").fill("申请总额")
    assert.equal(await field("total 显示格式").count(), 0)
    assert.equal(await field("total 小数位").count(), 0)
    await field("largest 图形").selectOption("line")
    assert.deepEqual(writes, [])
    const updated = await commit("应用设置")
    assert.equal(updated.revision, saved.revision + 1)
    assert.deepEqual(writes, ["PUT"])
    const [chart] = updated.document.components
    assert.equal(chart.title, "每日申请金额")
    assert.equal(chart.chartType, "area")
    assert.deepEqual(chart.time.range, { type: "rolling", unit: "day", count: 7 })
    assert.equal(chart.time.unit, undefined)
    assert.equal(chart.time.fill, "zero")
    assert.deepEqual(chart.appearance, {
        legend: false, grid: false, labels: true, smooth: true, height: 320, palette: "warm",
        xTitle: "申请日", yTitle: "支付金额",
    })
    assert.equal(chart.valueFormat, undefined)
    assert.equal(chart.series[0].format, undefined)
    assert.equal(chart.fieldLabels.find((label) => label.field === "total").label, "申请总额")
    assert.equal(chart.series[0].mark, "line")
    const checkSaved = async () => {
        await after.locator("path.recharts-area-area").waitFor()
        await after.locator("path.recharts-line-curve").waitFor()
        await after.getByText(/缺少 5 个时段，按设置补零/).waitFor()
        assert.match(await after.locator("figcaption").innerText(), /面积图 · 横轴 申请日 · 纵轴 支付金额/)
        assert.equal(await after.getByLabel("时间范围", { exact: true }).locator("option:checked").textContent(), "最近 7 天")
        assert.equal(await after.getByLabel("时间粒度", { exact: true }).locator("option:checked").textContent(), "自动（按日）")
        assert.equal(await after.getByRole("group", { name: "图例" }).count(), 0)
        assert.equal(await after.locator(".recharts-cartesian-grid").count(), 0)
        assert.equal((await after.locator("[data-chart]").boundingBox()).height, 320)
    }
    const labelConflicts = () => after.locator("text.recharts-label").evaluateAll((nodes) => {
        const labels = nodes.map((node) => node.getBoundingClientRect())
        return labels.filter((a, i) => labels.slice(i + 1).some((b) =>
            a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom)).length
    })
    await checkSaved()
    assert.deepEqual((await commit("撤销")).document, saved.document)
    await before.locator("path.recharts-line-curve").nth(1).waitFor()
    assert.deepEqual((await commit("重做")).document, updated.document)
    await checkSaved()
    const [reopened] = await Promise.all([page.waitForResponse(workspace + "/query"), page.reload()])
    const daily = await reopened.json()
    await checkSaved()
    // Drill twice after changing the chart and reopening. Each back step restores its own interval.
    await choosePoint(day)
    const hourly = await navigate("下钻到小时", hour)
    assert.deepEqual(hourly.rows, preview.rows)
    const key = hourly.rows[0].period
    await choosePoint(key)
    const pinnedHour = { ...hour, ...(hourly.calendar.anchor !== undefined && { anchor: hourly.calendar.anchor }) }
    const minute = await navigate("下钻到分钟", { ...pinnedHour, unit: "minute", clip: { key, unit: "hour" } })
    assert.equal(minute.calendar.unit, "minute")
    assert.equal(minute.calendar.keys.length, 60)
    assert.deepEqual(minute.rows, preview.rows)
    assert.deepEqual((await navigate("返回上一级", pinnedHour)).rows, hourly.rows)
    const originalDay = { ...reopened.request().postDataJSON().params.chart, anchor: daily.calendar.anchor }
    const restored = await navigate("返回上一级", originalDay)
    assert.deepEqual(restored.rows, daily.rows)
    assert.deepEqual(restored.calendar, daily.calendar)
    await checkSaved()
    assert.equal(await button("返回上一级").count(), 0)
    assert.deepEqual((await read()).document, updated.document)
    assert.deepEqual(writes, ["PUT", "PUT", "PUT"])
    await after.locator("text.recharts-label").filter({ hasText: /^10100$/ }).waitFor()
    const desktop = await labelConflicts()
    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    await button("图表全屏").click()
    await button("退出图表全屏").click()
    await settings()
    assert.equal(await field("图表标题").inputValue(), chart.title)
    assert.equal(await field("调色板").inputValue(), chart.appearance.palette)
    const bounds = await dialog.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= 375 && bounds.y + bounds.height <= 740)
    assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth))
    await field("图表标题").fill("手机预览未提交")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await after.waitFor()
    await after.locator("text.recharts-label").first().waitFor()
    const narrow = await labelConflicts()
    assert.equal(await after.locator("text.recharts-label").filter({ hasText: "补零" }).count(), 0)
    await button("图表全屏").click()
    await settings()
    await field("默认时间范围").selectOption({ label: "最近 30 天" })
    await field("默认时间粒度").selectOption("day")
    await field("最近时长").fill("15")
    const rolling = await commit("应用设置")
    assert.deepEqual(rolling.document.components[0].time.range, { type: "rolling", unit: "day", count: 15 })
    assert.equal(rolling.document.components[0].time.unit, "day")
    assert.equal(await after.getByLabel("时间范围", { exact: true }).locator("option:checked").textContent(), "最近 15 天")
    await button("退出图表全屏").waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "更多图表操作")
    await button("退出图表全屏").click()
    await commit("撤销")
    await checkSaved()
    await page.setViewportSize({ width: 740, height: 320 })
    await button("图表全屏").click()
    await more()
    await page.waitForFunction(() => {
        const p = document.querySelector('[data-slot="popover-content"]')
        const menu = p?.getBoundingClientRect()
        const first = p?.querySelector("button")?.getBoundingClientRect()
        return menu && first && menu.y >= 0 && menu.bottom <= window.innerHeight && first.top >= menu.top && first.bottom <= menu.bottom
    })
    await page.keyboard.press("Escape")
    await button("退出图表全屏").click()
    const latest = await read()
    assert.equal(latest.revision, updated.revision + 4)
    assert.deepEqual(latest.document, updated.document)
    assert.deepEqual(writes, ["PUT", "PUT", "PUT", "PUT", "PUT"])
    assert.deepEqual(errors, [])
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
    assert.deepEqual({ desktop, narrow }, { desktop: 0, narrow: 0 }, "Chart labels must not overlap")

    // Simulate midnight inside the same calendar month. A period applies to rows and to their separate total.
    const period = { field: "paid_at", range: { type: "calendar", unit: "month" } }
    const rollover = await post("/api/workspaces", {
        version: 3, title: "服务端跨日刷新",
        queries: [{
            id: "q",
            datasourceId: source.id,
            table: "payments",
            fields: ["payment_id", "amount"],
            limit: 2,
            operation: { id: "data.query", version: 2 },
            sql: "SELECT payment_id, amount FROM payments ORDER BY payment_id ASC",
        }],
        components: [
            { type: "table", id: "rows", title: "月内订单", queryId: "q", period },
            { type: "count", id: "month", title: "月内笔数", queryId: "q", period },
            { type: "count", id: "all", title: "全部笔数", queryId: "q" },
        ],
    })
    const endpoint = origin + "/api/workspaces/" + rollover.id + "/query"
    const observed = []
    let nextDay = false
    await page.route(endpoint, async route => {
        const request = route.request()
        const label = request.headers()["x-shuriva-page-info"] === "total" ? "total" : request.postDataJSON().componentId
        observed.push(label)
        if (nextDay) return route.continue()
        const response = await route.fetch()
        await route.fulfill({ response, headers: { ...response.headers(), date: new Date("2026-05-02T23:59:30").toUTCString() } })
    })
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.goto(origin + "/community?workspace=" + rollover.id)
    const total = region("月内订单").getByText("共 5 条", { exact: true })
    const count = region("月内笔数").getByText("5", { exact: true })
    await Promise.all([total.waitFor(), count.waitFor(), region("全部笔数").getByText("5", { exact: true }).waitFor()])
    assert.deepEqual(observed.splice(0).sort(), ["all", "month", "rows", "total"])
    nextDay = true
    await Promise.all([
        page.waitForResponse(response => response.url() === endpoint && response.request().headers()["x-shuriva-page-info"] === "total"),
        page.clock.fastForward(65_000),
    ])
    await Promise.all([total.waitFor(), count.waitFor()])
    assert.deepEqual(observed.sort(), ["month", "rows", "total"])
    assert.deepEqual(errors, [])
}
