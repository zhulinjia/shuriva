import assert from "node:assert/strict"

export default async function chartLinks(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath, relatedPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "支付验收库", engine: "sqlite", config: { path: paymentPath } })
    const other = await post("/api/datasources", { name: "另一个支付库", engine: "sqlite", config: { path: relatedPath } })
    const base = { datasourceId: source.id, table: "payments", limit: 100 }
    const filters = [{ field: "amount", operator: "gte", value: 600 }]
    const groups = {
        ...base, id: "states", fields: ["state", "attempts"], groupBy: ["state"],
        aggregates: [{ fn: "count", field: "payment_id", as: "attempts" }], orderBy: { field: "attempts", direction: "desc" },
    }
    const amounts = {
        ...base, id: "amounts", fields: ["period", "total"], filters, groupBy: ["period"],
        timeBucket: { field: "paid_at", as: "period", unit: "day" },
        aggregates: [{ fn: "sum", field: "amount", as: "total" }], orderBy: { field: "period", direction: "asc" },
    }
    const rows = {
        ...base, id: "payments", fields: ["state", "amount"], filters, orderBy: { field: "amount", direction: "asc" }, limit: 1,
    }
    const states = {
        id: "status", title: "状态分布", type: "chart", chartType: "bar", queryId: "states",
        xField: "state", yField: "attempts", links: ["list", "trend"], layout: { width: "half" },
    }
    const trend = {
        id: "trend", title: "申请趋势", type: "chart", chartType: "bar", queryId: "amounts",
        xField: "period", yField: "total", time: { range: "all", unit: "month" }, layout: { width: "half" },
    }
    const table = { id: "list", title: "申请列表", type: "table", queryId: "payments" }
    const initial = {
        version: 2, title: "状态联动", queries: [groups, amounts, rows], components: [states, trend, table],
    }
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    const endpoint = workspace + "/query"

    // Both isolated databases contain payments(state, amount). Identical column names never grant a cross-source link.
    for (const invalid of [
        { queries: [groups, amounts, { ...rows, datasourceId: other.id }] },
        { components: [{ ...states, links: ["status"] }, trend, table] },
        { components: [{ ...states, links: ["trend"] }, { ...trend, links: ["list"] }, table] },
        { components: [{ ...states, links: ["list", "list"] }, trend, table] },
    ]) {
        const response = await page.request.put(workspace, {
            headers, data: { revision: saved.revision, document: { ...initial, ...invalid } },
        })
        assert.equal(response.status(), 400, "An invalid chart link must not be saved")
    }
    for (const link of [
        { componentId: "trend", value: "2026-05-01", chart: { unit: "month" } },
        { componentId: "status", value: "PAID", field: "amount" },
    ]) {
        const response = await page.request.post(endpoint, {
            headers, data: { revision: saved.revision, componentId: "list", params: { link } },
        })
        assert.equal(response.status(), 400)
        assert.equal((await response.json()).rows, undefined)
    }
    const reads = []
    const writes = []
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url() === endpoint) reads.push(request.postDataJSON())
        if (request.method() === "PUT" || request.url() === origin + "/api/assistant/turns") writes.push(request.url())
    })
    const region = (name) => page.getByRole("region", { name, exact: true })
    const sourceChart = region(states.title)
    const targetChart = region(trend.title)
    const list = region(table.title)
    const pager = list.getByRole("navigation", { name: "表格分页" })
    const cell = (value) => list.getByRole("cell", { name: String(value), exact: true })
    const count = (n) => pager.getByText("共 " + n + " 条", { exact: true }).waitFor()
    const bars = (chart) => chart.locator(".recharts-bar-rectangle path")
    const clear = sourceChart.getByRole("button", { name: "清除联动", exact: true })
    const grain = targetChart.getByLabel("时间粒度", { exact: true })
    const read = (id, total = false) => page.waitForResponse((response) => {
        const request = response.request()
        return response.url() === endpoint && request.postDataJSON().componentId === id &&
            (request.headers()["x-shuriva-page-info"] === "total") === total
    })
    const change = async (trigger, value, n, first, monthly) => {
        const [pageRead, chartRead] = await Promise.all([read("list"), read("trend"), trigger.click()])
        const link = value ? { componentId: "status", value } : undefined
        for (const response of [pageRead, chartRead]) {
            assert.ok(response.ok(), await response.text())
            assert.deepEqual(response.request().postDataJSON().params.link, link)
        }
        assert.deepEqual((await pageRead.json()).rows, [{ state: value ?? "PAID", amount: first }])
        assert.deepEqual((await chartRead.json()).rows, [{ period: "2026-05-01", total: monthly }])
        await cell(first).waitFor()
        await count(n)
        await pager.getByText("第 1 页 · 第 1 条", { exact: true }).waitFor()
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await count(4)
    await cell(600).waitFor()
    await bars(targetChart).first().waitFor()
    await pager.getByRole("button", { name: "末页" }).click()
    await cell(9000).waitFor()
    // The source has four PAID rows. The targets still exclude the payment below their fixed threshold.
    const paid = bars(sourceChart).first()
    const failed = bars(sourceChart).nth(1)
    const [total] = await Promise.all([read("list", true), change(paid, "PAID", 3, 600, 2500)])
    assert.deepEqual(total.request().postDataJSON().params.link, { componentId: "status", value: "PAID" })
    assert.deepEqual(await total.json(), { total: 3 })
    await clear.waitFor()
    const [next] = await Promise.all([read("list"), pager.getByRole("button", { name: "下一页" }).click()])
    assert.equal(next.request().postDataJSON().params.link.value, "PAID")
    await cell(900).waitFor()
    await change(failed, "FAILED", 1, 9000, 9000)
    await cell("FAILED").waitFor()
    await change(clear, undefined, 4, 600, 11500)
    await clear.waitFor({ state: "hidden" })

    assert.equal(await grain.inputValue(), "month")
    await bars(targetChart).first().click()
    const drill = targetChart.getByRole("button", { name: "下钻到日" })
    const [daily] = await Promise.all([read("trend"), drill.click()])
    assert.deepEqual(daily.request().postDataJSON().params.chart, { from: "2026-05-01", to: "2026-05-31", unit: "day" })
    assert.deepEqual((await daily.json()).rows, [{ period: "2026-05-01", total: 9600 }, { period: "2026-05-02", total: 1900 }])
    await bars(targetChart).nth(1).waitFor()
    assert.equal(await grain.inputValue(), "day")
    const beforeZoom = reads.length
    await targetChart.getByRole("button", { name: "更多图表操作" }).click()
    await page.getByLabel("起点", { exact: true }).selectOption("1")
    await page.getByLabel("终点", { exact: true }).selectOption("2")
    await page.keyboard.press("Escape")
    await bars(targetChart).nth(1).waitFor({ state: "hidden" })
    await bars(targetChart).first().hover()
    const tooltip = targetChart.locator("[data-chart]").getByRole("status")
    assert.match(await tooltip.innerText(), /2026-05-02[\s\S]*1900/)
    assert.equal(reads.length, beforeZoom, "Changing the visible interval must reuse the existing points")
    const back = targetChart.getByRole("button", { name: "返回上一级" })
    const [month] = await Promise.all([read("trend"), back.click()])
    assert.deepEqual(month.request().postDataJSON().params.chart, { unit: "month" })
    assert.equal(await grain.inputValue(), "month")
    await bars(targetChart).first().waitFor()
    await change(paid, "PAID", 3, 600, 2500)
    await page.reload()
    await count(4)
    await cell(600).waitFor()
    assert.equal(await clear.count(), 0)
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, saved.revision)
    assert.deepEqual(after.document, saved.document)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
}
