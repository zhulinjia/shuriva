import { grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"

export default async function chartTypes(page, origin) {
    const headers = { origin, "x-shuriva-request": "1", "x-shuriva-transforms": "5" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "支付验收库", engine: "sqlite", config: { path: paymentPath } })
    await grantFixture(page, origin, source.id)
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "payments", limit: 100 }
    const count = { fn: "count", field: "payment_id", as: "attempts" }
    const sum = { fn: "sum", field: "amount", as: "total" }
    const states = {
        ...base, id: "states", fields: ["state", "attempts", "total"], sql: "SELECT state, COUNT(payment_id) AS attempts, SUM(amount) AS total FROM payments GROUP BY state ORDER BY attempts DESC",
        annotations: { dimensions: ["state"], measures: [count, sum] },
    }
    const daily = {
        ...base, id: "daily", fields: ["period", "attempts", "total"], timeAxis: { field: "paid_at", as: "period", unit: "day" },
        sql: "SELECT DATE(paid_at) AS period, COUNT(payment_id) AS attempts, SUM(amount) AS total FROM payments GROUP BY DATE(paid_at) ORDER BY period",
        annotations: { dimensions: ["period"], measures: [count, sum] },
    }
    const queries = [
        states, { ...states, id: "limited", limit: 1 }, daily,
        { ...daily, id: "byState", fields: ["period", "state", "attempts"], sql: "SELECT DATE(paid_at) AS period, state, COUNT(payment_id) AS attempts FROM payments GROUP BY DATE(paid_at), state ORDER BY period",
            annotations: { dimensions: ["period", "state"], measures: [count] } },
        { ...base, id: "payments", fields: ["payment_id", "amount"], identity: "payment_id", sql: "SELECT payment_id, amount FROM payments ORDER BY payment_id" },
    ]
    const group = { queryId: "states", xField: "state", yField: "attempts" }
    const days = { queryId: "daily", xField: "period", yField: "attempts" }
    const split = { ...days, queryId: "byState", splitBy: "state" }
    const stack = { ...split, time: { fill: "zero" } }
    const format = { format: "currency", scale: "cents", currency: "CNY" }
    const plots = {
        horizontalBar: { ...group, title: "条形图" },
        area: { ...days, title: "面积图" },
        stackedBar: { ...stack, title: "堆叠柱状图" },
        stackedArea: { ...stack, title: "堆叠面积图" },
        combo: { ...days, title: "组合图", series: [{ field: "total", axis: "right", label: "申请金额", format }] },
        pie: { ...group, title: "饼图" },
        donut: { ...group, title: "环形图" },
        scatter: { queryId: "payments", title: "散点图", xField: "payment_id", yField: "amount", valueFormat: format },
        funnel: { ...group, title: "漏斗图" },
        heatmap: { ...split, title: "热力图" },
    }
    const components = Object.entries(plots).map(([chartType, props]) => ({
        id: chartType, type: "chart", chartType, layout: { width: "half" }, ...props,
    }))
    components.push({ ...components.find((item) => item.id === "pie"), id: "partial", queryId: "limited", title: "范围不完整" })
    const initial = { version: 2, title: "支付图表", queries, components }
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    for (const [id, invalid] of [
        ["pie", { ...group, series: [{ field: "total" }] }],
        ["donut", split],
        ["funnel", split],
        ["scatter", group],
        ["heatmap", days],
        ["stackedBar", days],
        ["stackedArea", { ...days, series: [{ field: "total", axis: "right" }] }],
        ["combo", days],
        ["combo", { ...days, series: [{ field: "total", mark: "bar" }] }],
    ]) {
        const changed = components.map((item) => item.id === id ? { id, type: "chart", chartType: id, title: item.title, ...invalid } : item)
        const used = queries.filter((query) => changed.some((item) => item.queryId === query.id))
        const response = await page.request.put(workspace, {
            headers, data: { revision: saved.revision, document: { ...initial, components: changed, queries: used } },
        })
        assert.equal(response.status(), 400, id + " must reject invalid chart bindings")
        if (id === "scatter") assert.equal((await response.json()).code, "workspace_invalid_chart_binding")
    }

    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    const region = (name) => page.getByRole("region", { name, exact: true })
    const plot = (id) => region(plots[id].title)
    const bars = (id) => plot(id).locator(".recharts-bar-rectangle path")
    const areas = (id) => plot(id).locator("path.recharts-area-area")
    const surface = (id) => plot(id).getByRole("application")
    const tooltip = (id) => plot(id).locator("[data-chart]").getByRole("status")
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    for (const [id, { title }] of Object.entries(plots)) {
        await plot(id).locator("figcaption").filter({ hasText: new RegExp("^" + title) }).waitFor()
    }
    const rects = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()))
    await bars("horizontalBar").nth(1).waitFor()
    const [paid, failed] = await rects(bars("horizontalBar"))
    assert.ok(paid.width > paid.height && Math.abs(paid.width / failed.width - 4) < 0.01)
    await bars("horizontalBar").first().hover()
    assert.match(await tooltip("horizontalBar").innerText(), /PAID[\s\S]*attempts · 4/)
    await areas("area").waitFor()
    assert.equal(await areas("area").count(), 1)

    // The two states occupy one horizontal slot on 1 May. Their vertical spans must meet without overlap.
    await bars("stackedBar").nth(2).waitFor()
    const segments = (await rects(bars("stackedBar"))).filter(({ height }) => height > 0).sort((a, b) => a.x - b.x || a.y - b.y)
    assert.equal(segments.length, 3)
    assert.equal(segments[0].x, segments[1].x)
    assert.ok(segments[1].x < segments[2].x && Math.abs(segments[0].bottom - segments[1].top) < 1)
    await areas("stackedArea").nth(1).waitFor()
    assert.equal(await areas("stackedArea").count(), 2)
    await page.mouse.move(0, 0)
    await surface("stackedArea").focus()
    await tooltip("stackedArea").getByText(/PAID · 2/).waitFor()
    await surface("stackedArea").press("ArrowRight")
    await tooltip("stackedArea").getByText(/FAILED · 0（补零）/).waitFor()
    await bars("combo").nth(1).waitFor()
    await plot("combo").locator("path.recharts-line-curve").waitFor()
    await surface("combo").focus()
    await tooltip("combo").getByText(/申请金额 · ¥101\.00/).waitFor()
    assert.match(await tooltip("combo").innerText(), /attempts · 3/)

    const special = (id) => plot(id).locator('[data-special-plot="' + id + '"]')
    const point = (id, index) => special(id).locator('[data-plot-point="' + index + '"]')
    const info = (id) => special(id).locator("[data-plot-tooltip]")
    for (const id of ["pie", "donut"]) {
        const sectors = special(id).locator("svg path")
        await sectors.nth(1).waitFor()
        assert.equal(await sectors.count(), 2)
        const filled = await sectors.first().evaluate((sector) => {
            const { width, height } = sector.ownerSVGElement.viewBox.baseVal
            return [0.6, 0.9].map((x) => sector.isPointInFill(new DOMPoint(x * width, height / 2)))
        })
        assert.deepEqual(filled, [id === "pie", true])
    }
    const stages = await rects(special("funnel").locator("svg rect"))
    assert.equal(stages.length, 2)
    assert.ok(Math.abs(stages[0].width / stages[1].width - 4) < 0.01)
    for (const id of ["pie", "donut", "funnel"]) {
        await special(id).focus()
        await special(id).press("Home")
        assert.match(await info(id).innerText(), /PAID[\s\S]*4/)
        if (id !== "funnel") assert.match(await info(id).innerText(), /80(?:\.0+)?%/)
        await special(id).press("ArrowRight")
        assert.match(await info(id).innerText(), /FAILED[\s\S]*1/)
        if (id !== "funnel") assert.match(await info(id).innerText(), /20(?:\.0+)?%/)
    }
    await region("范围不完整").getByText(/数据范围不完整，无法计算占比/).waitFor()
    assert.equal(await region("范围不完整").locator("[data-special-plot]").count(), 0)
    assert.equal(await special("scatter").locator("[data-plot-point]").count(), 5)
    await point("scatter", 2).hover()
    assert.match(await info("scatter").innerText(), /3[\s\S]*¥90\.00/)
    await special("scatter").press("End")
    assert.match(await info("scatter").innerText(), /5[\s\S]*¥10\.00/)
    await page.mouse.move(0, 0)
    assert.equal(await point("heatmap", 1).innerText(), "—")
    await special("heatmap").focus()
    await special("heatmap").press("Home")
    await special("heatmap").press("ArrowRight")
    assert.match(await info("heatmap").innerText(), /无记录/)
    await special("heatmap").press("ArrowDown")
    assert.match(await info("heatmap").innerText(), /PAID[\s\S]*2/)

    const editor = page.getByRole("dialog", { name: "显示脚本" })
    async function checkRow(source, expected) {
        await editor.getByLabel("处理范围").selectOption("row")
        assert.equal(await editor.getByRole("checkbox").count(), 0)
        await editor.getByLabel("脚本源码").fill(source)
        const [request] = await Promise.all([
            page.waitForRequest((item) => item.url().endsWith("/api/workspaces/transforms/trial")),
            editor.getByRole("button", { name: "试运行" }).click(),
        ])
        assert.equal(Object.hasOwn(request.postDataJSON().spec, "inputs"), false)
        await editor.getByRole("status").filter({ hasText: "试运行成功" }).waitFor()
        assert.deepEqual(await editor.locator("ol li").allTextContents(), expected)
        await editor.getByRole("button", { name: "取消" }).click()
        await editor.waitFor({ state: "hidden" })
    }
    await region("散点图").getByRole("button", { name: "显示脚本 · 散点图" }).click()
    assert.deepEqual(await editor.getByLabel("目标字段").locator("option").allTextContents(), ["amount"])
    await checkRow('row => "user_id" in row ? -1 : row.payment_id + row.amount', ["601", "902", "9003", "504", "1005"])

    await plot("horizontalBar").getByRole("button", { name: "显示脚本 · 条形图" }).click()
    assert.deepEqual(await editor.getByLabel("目标字段").locator("option").allTextContents(), ["attempts", "state"])
    await checkRow('row => row.state === "PAID" ? row.total / row.attempts : -row.total', ["750", "-9000"])

    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    for (const id of Object.keys(plots)) {
        const container = plot(id).locator("[data-chart], [data-special-plot]")
        await container.scrollIntoViewIfNeeded()
        const bounds = await container.boundingBox()
        assert.ok(bounds && bounds.width > 0 && bounds.x >= 0 && bounds.x + bounds.width <= 375, id + " must fit the narrow viewport")
    }
    assert.deepEqual(errors, [])
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, saved.revision)
    assert.deepEqual(after.document, saved.document)
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
}
