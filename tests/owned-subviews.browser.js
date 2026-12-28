import assert from "node:assert/strict"

export default async function ownedSubviews(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    page.setDefaultTimeout(10_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers: { origin, "x-shuriva-request": "1" }, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "orders" }
    const records = {
        ...base, fields: ["id", "reference", "status", "placed_day"], identity: "id", sql: "SELECT id, reference, status, placed_day FROM orders ORDER BY id", limit: 2,
    }
    const open = { id: "state", label: "订单状态", field: "status", valueType: "text", operator: "eq", defaultValue: "open" }
    const subview = { ownerId: "trend", event: "point", mode: "drawer", title: "当天订单" }
    const saved = await post("/api/workspaces", {
        version: 2, title: "独立明细验收",
        queries: [
            {
                ...base, id: "days", fields: ["day", "n"], inputs: ["status"],
                timeAxis: { field: "placed_day", as: "day", unit: "day" },
                sql: "SELECT DATE(placed_day) AS day, COUNT(id) AS n FROM orders GROUP BY DATE(placed_day) ORDER BY day",
                annotations: { dimensions: ["day"], measures: [{ fn: "count", field: "id", as: "n" }] },
            },
            { ...records, id: "publicList" }, { ...records, id: "dayList" }, { ...records, id: "dayCount" },
            { ...records, id: "paid", sql: "SELECT id, reference, status, placed_day FROM orders WHERE status = :status ORDER BY id", parameters: { status: "paid" } },
            { ...records, id: "paidList" },
        ],
        components: [
            {
                id: "trend", type: "chart", title: "每日订单", queryId: "days", chartType: "line",
                xField: "day", yField: "n", time: { unit: "day" }, pageFilters: [open],
            },
            { id: "list", type: "table", title: "原有列表", queryId: "publicList" },
            { id: "total", type: "count", title: "已付笔数", queryId: "paid" },
            { id: "subtotal", type: "count", title: "当日笔数", queryId: "dayCount", subview },
            { id: "rows", type: "table", title: "当日列表", queryId: "dayList", subview },
            { id: "paidRows", type: "table", title: "已付列表", queryId: "paidList",
                subview: { ownerId: "total", event: "inspect", mode: "dialog", title: "已付详情" } },
        ],
    })
    const workspace = origin + "/api/workspaces/" + saved.id
    const reads = []
    const writes = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === workspace + "/query") {
            reads.push({ ...request.postDataJSON(), total: request.headers()["x-shuriva-page-info"] === "total" })
        }
        if (["PUT", "PATCH", "DELETE"].includes(request.method()) || request.url().includes("/api/assistant/")) writes.push(request.url())
    })
    const by = (scope, role, name) => scope.getByRole(role, { name, exact: true })
    const region = name => by(page, "region", name)
    const button = (scope, name) => by(scope, "button", name)
    const cell = (scope, name) => by(scope, "cell", name).waitFor()
    const total = (scope, n) => scope.getByText("共 " + n + " 条", { exact: true }).waitFor()
    const search = async (scope, field, value) => {
        await scope.getByLabel("搜索范围").selectOption(field)
        const input = scope.getByLabel("搜索表格")
        await input.fill(value)
        await input.press("Enter")
    }
    const close = async dialog => {
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
    }
    const chart = region("每日订单")
    const dots = chart.locator(".recharts-line-dot")
    const list = region("原有列表")
    const checked = by(list, "checkbox", "选择第 1 行")
    const drawer = page.getByRole("dialog", { name: /当天订单/ })
    const rows = by(drawer, "region", "当日列表")
    await page.goto(origin + "/community?workspace=" + saved.id)
    await dots.nth(1).waitFor()
    await total(list, 13)
    await region("已付笔数").getByText("3", { exact: true }).waitFor()
    await button(chart, "更多图表操作").click()
    await button(page, "图表设置").click()
    const settings = by(page, "dialog", "图表设置")
    await settings.waitFor()
    assert.equal(await settings.getByText(/联动/).count(), 0)
    await close(settings)

    // Prepare a recognizable page, sort, selection and search unrelated to the chart's filter.
    await button(list, "id").click()
    await list.locator('th[aria-sort="ascending"]').waitFor()
    await cell(list, "SO-01")
    await button(list, "id").click()
    await cell(list, "SO-13")
    await search(list, "status", "paid")
    await total(list, 3)
    await button(list, "下一页").click()
    await cell(list, "SO-11")
    await checked.click()
    assert.ok(reads.every(r => ["trend", "list", "total"].includes(r.componentId)), "Closed children must not query")
    for (const title of ["当日列表", "当日笔数", "已付列表"]) assert.equal(await region(title).count(), 0)
    const publicReads = () => reads.filter(r => r.componentId === "list").length
    const baseline = publicReads()
    async function unchanged() {
        await cell(list, "SO-11")
        await total(list, 3)
        assert.equal(await list.getByLabel("搜索范围").inputValue(), "status")
        assert.equal(await list.getByLabel("搜索表格").inputValue(), "paid")
        assert.ok(await checked.isChecked())
        assert.equal(await list.locator('th[aria-sort="descending"]').count(), 1)
        assert.equal(publicReads(), baseline, "Opening or using a subview queried the original list")
        assert.equal(await button(chart, "清除联动").count(), 0)
    }
    async function openDay(index, count, first) {
        const start = reads.length
        await dots.nth(index).click()
        await drawer.waitFor()
        await total(rows, count)
        await cell(rows, first)
        await by(drawer, "region", "当日笔数").getByText(String(count), { exact: true }).waitFor()
        assert.equal(await rows.getByLabel("搜索表格").inputValue(), "")
        const expected = { componentId: "trend", value: "2026-06-0" + (index + 1), controls: { state: "open" }, chart: { unit: "day" } }
        const children = reads.slice(start).filter(r => ["subtotal", "rows"].includes(r.componentId))
        for (const id of ["subtotal", "rows"]) assert.ok(children.some(r => r.componentId === id && !r.total))
        if (count > records.limit) assert.ok(children.some(r => r.componentId === "rows" && r.total))
        for (const request of children) assert.deepEqual(request.params.link, expected)
        assert.equal(publicReads(), baseline)
    }

    // Day 1 contains 12 orders, of which only 9 match the chart's page filter.
    await openDay(0, 9, "SO-01")
    await button(rows, "下一页").click()
    await cell(rows, "SO-03")
    await search(rows, "reference", "SO-05")
    await total(rows, 1)
    await cell(rows, "SO-05")
    const before = reads.length
    const [inspection] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/workspaces/query-details"),
        button(rows, "SQL 查询详情").click(),
    ])
    assert.ok(inspection.ok(), await inspection.text())
    const query = reads.findLast(r => r.componentId === "rows" && !r.total)
    assert.deepEqual(inspection.request().postDataJSON().params, query.params)
    const sql = by(page, "dialog", "查询详情")
    await sql.getByText(/SELECT/i).first().waitFor()
    assert.equal(reads.length, before)
    await close(sql)
    await cell(rows, "SO-05")
    await close(drawer)
    await unchanged()
    await openDay(1, 1, "SO-10")
    await close(drawer)
    await unchanged()

    await button(region("已付笔数"), "查看明细").click()
    const dialog = page.getByRole("dialog", { name: /已付详情/ })
    const paid = by(dialog, "region", "已付列表")
    await total(paid, 3)
    await cell(paid, "SO-11")
    await close(dialog)
    await unchanged()

    await page.setViewportSize({ width: 390, height: 844 })
    await openDay(0, 9, "SO-01")
    assert.ok(await drawer.evaluate(node => {
        const box = node.getBoundingClientRect()
        return box.left >= -1 && box.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1
    }), "Drawer must fit the narrow viewport")
    await close(drawer)
    await unchanged()
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
    const after = await (await page.request.get(workspace)).json()
    assert.equal(after.revision, saved.revision)
    assert.deepEqual(after.document, saved.document)

    // Changing the workspace revision must revalidate the public page without losing an
    // unchanged selection. A subsequent sort is a different page and must clear it.
    await page.setViewportSize({ width: 1440, height: 900 })
    await button(page, "修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("独立明细验收 · 复核")
    const reload = page.waitForResponse(response => {
        if (response.url() !== workspace + "/query") return false
        const request = response.request().postDataJSON()
        return request.componentId === "list" && request.revision === saved.revision + 1 &&
            response.request().headers()["x-shuriva-page-info"] !== "total"
    })
    await button(page, "应用标题").click()
    assert.ok((await reload).ok())
    await cell(list, "SO-11")
    assert.ok(await checked.isChecked())
    await button(list, "id").click()
    await cell(list, "SO-11")
    await list.getByRole("checkbox", { name: "选择第 1 行", checked: false }).waitFor()
    assert.deepEqual(errors, [])
}
