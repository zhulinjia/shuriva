import assert from "node:assert/strict"

export default async function apiPeriod(page, origin) {
    page.setDefaultTimeout(15000)
    const headers = { origin, "x-shuriva-request": "1" }
    async function send(path, data, method = "POST") {
        const response = await page.request.fetch(origin + "/api/" + path, { method, headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await send("auth/login", { username: "admin", password: "shuriva" })
    const info = await (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL(info.provider).origin + "/fixture-api"
    const op = { id: "orders", name: "订单", path: "/dates", kind: "read", method: "GET", enabled: true, ai: true,
        automatic: false, inputs: [], page: { kind: "none" }, result: ["items"], fields: [
            { key: "name", path: ["name"], type: "string" },
            { key: "day", path: ["day"], type: "string", format: "date" },
            { key: "placed", path: ["placed"], type: "string", format: "datetime" },
        ] }
    const { id } = await send("datasources/api", { revision: 0, source: {
        name: "订单时间接口", engine: "rest", endpoint, auth: { kind: "none" }, operations: [op],
    } })
    const { revisions } = await send("datasources/" + id + "/api", undefined, "GET")
    const query = { id: "q", datasourceId: id, table: op.id, api: { revision: revisions[op.id] },
        operation: { id: "data.query", version: 2 }, sql: "SELECT name, day, placed FROM orders", fields: ["name", "day", "placed"] }
    const trend = { ...query, id: "trend", sql: "SELECT DATE(placed) AS bucket, COUNT(*) AS total FROM orders GROUP BY bucket ORDER BY bucket",
        fields: ["bucket", "total"], timeAxis: { field: "placed", as: "bucket" },
        annotations: { dimensions: ["bucket"], measures: [{ fn: "countRows", field: "*", as: "total" }] } }
    const chart = { type: "chart", queryId: "trend", chartType: "bar", xField: "bucket", yField: "total",
        time: { range: { type: "calendar", unit: "day" }, unit: "day" } }
    const ws = await send("workspaces", { version: 3, title: "日期筛选", queries: [query, trend, { ...query, id: "detail" }], components: [
        { id: "list", queryId: "q", title: "订单列表", type: "table" },
        { id: "counter", queryId: "q", title: "今日笔数", type: "count",
            period: { field: "placed", range: { type: "calendar", unit: "day" } } },
        { ...chart, id: "explore", title: "时段趋势" },
        { ...chart, id: "select", title: "按日统计" },
        { type: "table", id: "records", queryId: "detail", title: "时段记录",
            subview: { ownerId: "select", mode: "drawer", event: "point", title: "当日明细" } },
    ] })
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const click = (parent, name) => by(parent, "button", name).click()
    // A session with only API reads still needs the server's calendar, independent of the browser clock.
    await page.clock.install({ time: new Date("2019-10-03T11:00:00") })
    await page.goto(origin + "/community?workspace=" + ws.id)
    const table = by(page, "region", "订单列表")
    const firstRead = page.waitForResponse(origin + "/api/workspaces/api/read")
    await click(table, "读取数据")
    const calendar = (await firstRead).headers()
    const timeZone = calendar["x-shuriva-time-zone"]
    assert.ok(timeZone && calendar.date)
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(calendar.date))
    await by(table, "cell", "Earlier").waitFor()
    await by(table, "cell", "Current").waitFor()
    await click(table, "高级筛选")
    const dialog = by(page, "dialog", "高级筛选")
    await dialog.getByLabel("筛选字段").selectOption("placed")
    await dialog.getByLabel("筛选方式").selectOption("between")
    await dialog.getByLabel("快捷日期").selectOption("今天")
    assert.equal(await dialog.getByLabel("区间起始值").inputValue(), day)
    assert.equal(await dialog.getByLabel("区间结束值").inputValue(), day)
    await click(dialog, "应用条件")
    await by(table, "cell", "Earlier").waitFor({ state: "hidden" })
    await by(table, "cell", "Current").waitFor()
    const count = by(page, "region", "今日笔数")
    await click(count, "读取数据")
    await count.getByText("1", { exact: true }).waitFor()
    const explore = by(page, "region", "时段趋势")
    const grain = explore.getByLabel("时间粒度", { exact: true })
    const requests = []
    page.on("request", req => {
        if (req.url().endsWith("/workspaces/api/read")) requests.push(req.postDataJSON())
    })
    async function run(id, action) {
        const response = page.waitForResponse(r => r.url().endsWith("/workspaces/api/read") && r.request().postDataJSON().componentId === id)
        await action()
        const result = await response
        assert.ok(result.ok(), await result.text())
        return result.json()
    }
    await grain.selectOption("month")
    await grain.selectOption("day")
    const first = await run("explore", () => click(explore, "读取数据"))
    assert.equal(requests.length, 1, "A manual chart must wait for submission")
    assert.deepEqual(first.rows, [{ bucket: day, total: 1 }])
    const bar = region => region.locator(".recharts-bar-rectangle path").first()
    await bar(explore).click()
    const drill = await run("explore", () => click(explore, "下钻到小时"))
    assert.equal(drill.calendar.unit, "hour")
    assert.deepEqual(drill.rows, [{ bucket: day + " 22:00:00", total: 1 }])
    await run("explore", () => click(explore, "返回上一级"))
    const auto = await run("explore", () => grain.selectOption("auto"))
    assert.ok(auto.calendar.unit && requests.at(-1).runtime.chart.targetPoints)
    assert.ok(requests.slice(1).every(r => r.snapshotId === first.snapshotId && !r.refresh && !r.automatic))
    const inspection = page.waitForResponse(origin + "/api/workspaces/query-details")
    await click(explore, "SQL 查询详情")
    const details = await inspection
    assert.ok(details.ok(), await details.text())
    assert.equal(details.request().postDataJSON().params.chart.anchor, auto.calendar.anchor)
    const dialogSql = by(page, "dialog", "查询详情")
    await dialogSql.waitFor()
    await page.keyboard.press("Escape")
    await dialogSql.waitFor({ state: "hidden" })
    await click(explore, "更多图表操作")
    await click(page, "图表设置")
    const settings = by(page, "dialog", "图表设置")
    await settings.getByText("数据分析", { exact: true }).click()
    await settings.getByLabel("移动平均期数").waitFor()
    await by(settings, "checkbox", "累计").waitFor()
    assert.deepEqual(await settings.getByLabel("时间对比").locator("option").allTextContents(), ["关闭", "上一周期", "上年同期"])
    await page.keyboard.press("Escape")
    await settings.waitFor({ state: "hidden" })
    const select = by(page, "region", "按日统计")
    const owner = await run("select", () => click(select, "读取数据"))
    const records = await run("records", () => bar(select).click())
    assert.equal(requests.at(-1).snapshotId, owner.snapshotId)
    assert.equal(requests.at(-1).runtime.link.chart.unit, "day")
    assert.deepEqual(requests.at(-1).runtime.link.chart.range, { type: "fixed", from: day, to: day })
    assert.deepEqual(records.rows.map(row => row.name), ["Current"])
    await by(by(page, "region", "时段记录"), "cell", "Current").waitFor()
    await page.keyboard.press("Escape")
    const samePoint = await run("select", () => click(select, "下钻到小时"))
    assert.equal(samePoint.snapshotId, owner.snapshotId)
    assert.equal(requests.at(-1).snapshotId, owner.snapshotId)
    const beforeRollover = requests.length
    await page.clock.fastForward(86_400_000)
    await by(explore, "button", "按今天重新读取").waitFor()
    assert.equal(requests.length, beforeRollover)
    await run("explore", () => click(explore, "按今天重新读取"))
    assert.equal(requests.at(-1).refresh, true)
    await page.goto(origin + "/community?section=sources")
    const row = page.getByRole("listitem").filter({ hasText: "订单时间接口" })
    await click(row, "查看接口")
    const edit = by(page, "form", "编辑接口")
    assert.equal(await edit.getByLabel("字段类型 2").inputValue(), "date")
    assert.equal(await edit.getByLabel("字段类型 3").inputValue(), "datetime")
    await edit.getByLabel("字段类型 3").selectOption("string")
    await edit.getByLabel("字段类型 3").selectOption({ label: "日期时间" })
    assert.deepEqual(errors, [])
}
