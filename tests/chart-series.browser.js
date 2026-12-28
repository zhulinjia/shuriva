import { grantFixture } from "./fixtures/browser-access.js"
import { createChartSource } from "./fixtures/chart-source.js"
import assert from "node:assert/strict"

export default async function chartSeries(page, origin) {
    const { headers, post, source } = await createChartSource(page, origin)
    await grantFixture(page, origin, source.id)
    const base = {
        datasourceId: source.id, table: "payments", timeAxis: { field: "paid_at", as: "period", unit: "day" },
        operation: { id: "data.query", version: 2 }, limit: 100,
    }
    const count = { fn: "count", field: "payment_id", as: "attempts" }
    const sum = { fn: "sum", field: "amount", as: "total" }
    const format = { format: "currency", scale: "cents", currency: "CNY" }
    const measures = {
        id: "measures", type: "chart", title: "支付申请", queryId: "daily", chartType: "bar",
        xField: "period", yField: "attempts", fieldLabels: [{ field: "attempts", label: "申请笔数" }],
        series: [
            { field: "total", label: "申请总额", axis: "right", mark: "line", format },
            { field: "largest", label: "最大单笔", axis: "right", mark: "area", format },
        ],
    }
    const states = {
        id: "states", type: "chart", title: "各状态笔数", queryId: "by_state", chartType: "line",
        xField: "period", yField: "attempts", splitBy: "state",
    }
    const data = {
        version: 2, title: "支付趋势",
        queries: [
            { ...base, id: "daily", fields: ["period", "attempts", "total", "largest"], sql: "SELECT DATE(paid_at) AS period, COUNT(payment_id) AS attempts, SUM(amount) AS total, MAX(amount) AS largest FROM payments GROUP BY DATE(paid_at) ORDER BY period",
                annotations: { dimensions: ["period"], measures: [count, sum, { fn: "max", field: "amount", as: "largest" }] } },
            { ...base, id: "by_state", fields: ["period", "state", "attempts", "total"], sql: "SELECT DATE(paid_at) AS period, state, COUNT(payment_id) AS attempts, SUM(amount) AS total FROM payments GROUP BY DATE(paid_at), state ORDER BY period",
                annotations: { dimensions: ["period", "state"], measures: [count, sum] } },
        ],
        components: [measures, states],
    }
    const saved = await post("/api/workspaces", data)
    const workspace = origin + "/api/workspaces/" + saved.id
    // Every individual binding exists. Only the duplicate and the incompatible combination are invalid.
    for (const components of [
        [{ ...measures, series: [{ field: "attempts", label: "重复笔数" }] }, states],
        [{ ...measures, series: [measures.series[0], { field: "total" }] }, states],
        [measures, { ...states, series: [{ field: "total" }] }],
    ]) {
        const invalid = await page.request.put(workspace, { headers, data: { revision: saved.revision, document: { ...data, components } } })
        assert.equal(invalid.status(), 400, await invalid.text())
    }

    const errors = []
    const reads = []
    const writes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("response", (response) => {
        if (response.url() === workspace + "/query") reads.push(response)
    })
    page.on("request", (request) => {
        if (request.method() === "PUT" || request.url() === origin + "/api/assistant/turns") writes.push(request.url())
    })
    const region = (name) => page.getByRole("region", { name, exact: true })
    const mixed = region(measures.title)
    const split = region(states.title)
    const button = (chart, name) => chart.getByRole("button", { name, exact: true })
    const attempts = button(mixed, "申请笔数")
    const total = button(mixed, "申请总额")
    const largest = button(mixed, "最大单笔")
    const paid = button(split, "PAID")
    const failed = button(split, "FAILED")
    const plot = (chart) => chart.locator("[data-chart]")
    const surface = (chart) => plot(chart).getByRole("application")
    const tip = (chart) => plot(chart).getByRole("status")
    const pressed = async (legend, state) => assert.equal(await legend.getAttribute("aria-pressed"), String(state))
    const keepLast = async (legend) => {
        assert.ok(await legend.isDisabled())
        await pressed(legend, true)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    const bars = mixed.locator(".recharts-bar-rectangle path")
    const line = mixed.locator("path.recharts-line-curve")
    const area = mixed.locator("path.recharts-area-area")
    await bars.nth(1).waitFor()
    await line.waitFor()
    await area.waitFor()
    const axes = mixed.locator(".recharts-yAxis-tick-labels")
    await axes.nth(1).waitFor()
    assert.equal(await axes.count(), 2)
    const boxes = await axes.evaluateAll((nodes) => nodes.map((axis) => ({
        x: axis.getBoundingClientRect().x, text: axis.textContent,
    })).sort((a, b) => a.x - b.x))
    const mark = await bars.first().boundingBox()
    assert.ok(boxes[0].x < mark.x && boxes[1].x > mark.x + mark.width)
    assert.doesNotMatch(boxes[0].text, /¥/)
    assert.match(boxes[1].text, /¥/)
    for (const legend of [attempts, total, largest, paid, failed]) await pressed(legend, true)
    await surface(mixed).focus()
    await tip(mixed).getByText(/2026-05-01/).waitFor()
    const first = await tip(mixed).innerText()
    assert.match(first, /申请笔数 · 3/)
    assert.match(first, /申请总额 · ¥101\.00/)
    assert.match(first, /最大单笔 · ¥90\.00/)
    await surface(mixed).press("ArrowRight")
    await tip(mixed).getByText(/2026-05-02/).waitFor()
    assert.match(await tip(mixed).innerText(), /申请总额 · ¥19\.00/)

    await total.press("Enter")
    await pressed(total, false)
    await line.waitFor({ state: "hidden" })
    await area.waitFor()
    await page.mouse.move(mark.x + mark.width / 2, mark.y + mark.height / 2)
    await tip(mixed).getByText(/2026-05-01/).waitFor()
    assert.doesNotMatch(await tip(mixed).innerText(), /申请总额/)
    await largest.click()
    await area.waitFor({ state: "hidden" })
    await keepLast(attempts)
    await bars.nth(1).waitFor()
    await total.click()
    await largest.click()
    await line.waitFor()
    await area.waitFor()
    await page.mouse.move(0, 0)
    await surface(split).focus()
    await tip(split).getByText(/2026-05-01/).waitFor()
    assert.match(await tip(split).innerText(), /PAID · 2/)
    assert.match(await tip(split).innerText(), /FAILED · 1/)
    await surface(split).press("ArrowRight")
    await tip(split).getByText(/2026-05-02/).waitFor()
    assert.match(await tip(split).innerText(), /FAILED · 无记录/)
    await failed.click()
    await pressed(failed, false)
    await keepLast(paid)
    await pressed(total, true)
    await failed.click()
    await pressed(failed, true)
    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    for (const chart of [mixed, split]) {
        await page.waitForFunction((element) => {
            const bounds = element.getBoundingClientRect()
            return bounds.right <= window.innerWidth && [...element.querySelectorAll("svg text, button[aria-pressed]")].every((item) => {
                const rect = item.getBoundingClientRect()
                return rect.left >= bounds.left && rect.right <= bounds.right
            })
        }, await chart.elementHandle(), { timeout: 4000 })
    }
    assert.deepEqual(reads.map((response) => response.request().postDataJSON().componentId).sort(), ["measures", "states"])
    for (const response of reads) {
        const result = await response.json()
        const projected = response.request().postDataJSON().componentId === "measures" ? ["attempts", "largest", "period", "total"]
            : ["attempts", "period", "state", "total"]
        for (const row of result.rows) assert.deepEqual(Object.keys(row).sort(), projected)
        assert.doesNotMatch(JSON.stringify(result), /member-only-|payments\.sqlite/)
    }
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
    const after = await (await page.request.get(workspace)).json()
    assert.deepEqual(after.document, saved.document)
    assert.equal(after.revision, saved.revision)
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
}
