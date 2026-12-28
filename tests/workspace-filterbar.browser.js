import assert from "node:assert/strict"

export default async function workspaceFilterbar(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath, relatedPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = (name, path) => post("/api/datasources", { name, engine: "sqlite", config: { path } })
    const first = await source("支付记录", paymentPath)
    const second = await source("独立支付库", relatedPath)
    const pageFilters = [{ id: "paymentState", label: "支付状态", field: "state", operator: "eq", valueType: "text" }]
    const rows = {
        id: "orders",
        datasourceId: first.id,
        table: "payments",
        fields: ["state", "amount"],
        limit: 1,
        operation: { id: "data.query", version: 2 },
        sql: "SELECT state, amount FROM payments ORDER BY amount ASC",
    }
    const total = {
        id: "sum",
        datasourceId: first.id,
        table: "payments",
        fields: ["total"],
        inputs: ["state"],
        operation: { id: "data.query", version: 2 },
        sql: "SELECT SUM(amount) AS total FROM payments",
        annotations: { measures: [{ fn: "sum", field: "amount", as: "total" }] },
    }
    const other = {
        id: "other",
        datasourceId: second.id,
        table: "payments",
        fields: ["id", "state"],
        filters: [],
        operation: { id: "data.query", version: 2 },
        sql: "SELECT id, state FROM payments WHERE amount >= :p0",
        parameters: {"p0":120},
    }
    const saved = await post("/api/workspaces", {
        version: 2, title: "跨来源页面筛选", queries: [rows, total, other],
        components: [
            { type: "table", id: "list", title: "支付列表", queryId: rows.id, pageFilters },
            { type: "metric", id: "amount", title: "支付合计", queryId: total.id, field: "total", pageFilters },
            { type: "count", id: "independent", title: "另一来源笔数", queryId: other.id, pageFilters },
            { type: "count", id: "all", title: "全部笔数", queryId: rows.id },
        ],
    })
    const workspace = origin + "/api/workspaces/" + saved.id
    const reads = []
    const writes = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === workspace + "/query") reads.push(request.postDataJSON())
        if (request.method() === "PUT" || request.url() === origin + "/api/assistant/turns") writes.push(request.url())
    })
    const region = name => page.getByRole("region", { name, exact: true })
    const list = region("支付列表")
    const pager = list.getByRole("navigation", { name: "表格分页" })
    const cell = value => list.getByRole("cell", { name: String(value), exact: true }).waitFor()
    const filter = page.getByLabel("支付状态", { exact: true })
    const check = async (count, firstRow, amount, otherCount) => {
        await cell(firstRow)
        await pager.getByText("共 " + count + " 条", { exact: true }).waitFor()
        await pager.getByText("第 1 页 · 第 1 条", { exact: true }).waitFor()
        await region("支付合计").getByText(String(amount), { exact: true }).waitFor()
        await region("另一来源笔数").getByText(String(otherCount), { exact: true }).waitFor()
        await region("全部笔数").getByText("5", { exact: true }).waitFor()
    }
    const apply = async value => {
        const start = reads.length
        await filter.fill(value)
        assert.equal(reads.length, start, "Typing a filter must not issue queries")
        await page.getByRole("button", { name: "应用页面筛选", exact: true }).click()
        return start
    }
    const verifyBindings = (start, value) => {
        for (const id of ["list", "amount", "independent"]) {
            const sent = reads.slice(start).filter(request => request.componentId === id)
            assert.ok(sent.length > 0, "Missing filtered read for " + id)
            for (const request of sent) assert.deepEqual(request.params.controls, { paymentState: value })
        }
    }

    await page.setViewportSize({ width: 1440, height: 960 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await check(5, 500, 12000, 4)
    assert.equal(await filter.count(), 1, "Shared IDs must render only one input")
    const next = pager.getByRole("button", { name: "下一页" })
    await next.click()
    await cell(600)
    const paid = await apply("PAID")
    await check(4, 500, 3000, 3)
    verifyBindings(paid, "PAID")
    await next.click()
    await cell(600)
    const failed = await apply("FAILED")
    await check(1, 9000, 9000, 1)
    verifyBindings(failed, "FAILED")
    await page.getByRole("button", { name: "清空页面筛选", exact: true }).click()
    await check(5, 500, 12000, 4)
    assert.equal(await filter.inputValue(), "")
    assert.ok(reads.filter(request => request.componentId === "all").every(request => !request.params?.controls?.paymentState))
    assert.deepEqual((await (await page.request.get(workspace)).json()).document, saved.document)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
