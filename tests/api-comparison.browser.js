import assert from "node:assert/strict"

export default async function apiComparison(page, origin) {
    page.setDefaultTimeout(15000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const headers = { origin, "x-shuriva-request": "1" }
    async function send(path, data, method = "POST") {
        const response = await page.request.fetch(origin + "/api/" + path, { method, headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await send("auth/login", { username: "admin", password: "shuriva" })
    const info = await (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL(info.provider).origin + "/fixture-api"
    const operation = {
        enabled: true, ai: true, automatic: false, kind: "read", method: "GET", id: "directory", name: "订单", path: "/comparison",
        inputs: [{ key: "channel", type: "string", label: "渠道", required: true }], page: { kind: "none" }, result: ["items"],
        fields: [{ key: "placed", type: "string", format: "datetime", path: ["placed"] }, { key: "amount", type: "integer", path: ["amount"] }],
    }
    const { id } = await send("datasources/api", { revision: 0,
        source: { name: "销售接口", engine: "rest", endpoint, auth: { kind: "none" }, operations: [operation] } })
    const { revisions } = await send("datasources/" + id + "/api", undefined, "GET")
    const query = { id: "trend", datasourceId: id, table: "directory", api: { revision: revisions.directory },
        operation: { id: "data.query", version: 2 }, fields: ["bucket", "total"], timeAxis: { field: "placed", as: "bucket" },
        sql: "SELECT DATE(placed) AS bucket, SUM(amount) AS total FROM directory GROUP BY bucket ORDER BY bucket",
        annotations: { dimensions: ["bucket"], measures: [{ field: "amount", fn: "sum", as: "total" }] } }
    const chart = (id, title, comparison, date = "2026-05-02") => ({
        id, title, queryId: "trend", type: "chart", chartType: "line", xField: "bucket", yField: "total", analysis: { comparison },
        time: { unit: "day", range: { type: "fixed", from: date, to: date }, fill: "zero" },
    })
    const ws = await send("workspaces", { version: 3, title: "销售对比", queries: [query], components: [
        chart("compare", "上期销售额", "previous"), chart("year", "同期销售额", "year"), chart("empty", "缺少基期", "year", "2026-05-01"),
        chart("missing", "缺少本期", "previous", "2026-04-30"),
    ] })
    const readUrl = origin + "/api/workspaces/api/read"
    const reads = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    let failOnce = true
    let deny = false
    await page.route(readUrl, async route => {
        const read = route.request().postDataJSON()
        reads.push(read)
        if (deny && read.snapshotId) return route.fulfill({ status: 403, json: {} })
        if (read.componentId === "year" && read.snapshotId && failOnce) {
            failOnce = false
            return route.fulfill({ status: 503, json: {} })
        }
        return route.continue()
    })
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const click = (parent, name) => by(parent, "button", name).click()
    const headline = parent => parent.locator("[data-chart-trend] summary")
    async function primary(parent, refresh = false) {
        if (!refresh) await parent.getByRole("textbox", { name: /渠道/ }).fill("online")
        const response = page.waitForResponse(r => r.url() === readUrl && !r.request().postDataJSON().snapshotId)
        await click(parent, refresh ? "重新读取" : "读取数据")
        const result = await response
        assert.ok(result.ok(), await result.text())
        assert.equal(result.request().postDataJSON().refresh, refresh)
        return (await result.json()).snapshotId
    }
    function checkSnapshot(snapshotId) {
        const prior = reads.at(-1)
        assert.ok(snapshotId)
        assert.equal(prior.snapshotId, snapshotId)
        assert.deepEqual(prior.params.inputs, { channel: "online" })
        assert.equal(prior.automatic, false)
        assert.equal(prior.refresh, false)
        return prior.runtime.chart
    }

    await page.goto(origin + "/community?workspace=" + ws.id)
    const compare = by(page, "region", "上期销售额")
    await compare.waitFor()
    assert.equal(reads.length, 0)
    const first = await primary(compare)
    await headline(compare).waitFor()
    assert.match(await headline(compare).innerText(), /较上期 2026-05-01 · 0\.5/)
    assert.equal(reads.length, 2)
    const previous = checkSnapshot(first)
    assert.equal(previous.range.from, "2026-05-01")
    await click(compare, "SQL 查询详情")
    const details = by(page, "dialog", "查询详情")
    const tab = by(details, "tab", "对比时段")
    await tab.waitFor()
    // The current-period request may still be pending when the second tab opens.
    const inspected = page.waitForResponse(response => response.url() === origin + "/api/workspaces/query-details" &&
        response.request().postDataJSON().params.chart?.range?.from === previous.range.from)
    await tab.click()
    const response = await inspected
    assert.ok(response.ok(), await response.text())
    assert.deepEqual(response.request().postDataJSON().params.chart.range, previous.range)
    await page.keyboard.press("Escape")
    await details.waitFor({ state: "hidden" })

    const next = await primary(compare, true)
    await headline(compare).waitFor()
    assert.notEqual(next, first)
    checkSnapshot(next)
    const aligned = page.waitForResponse(r => r.url() === readUrl && r.request().postDataJSON().runtime.chart?.compare === "previous")
    await compare.getByLabel("时间粒度", { exact: true }).selectOption("auto")
    const auto = await (await aligned).json()
    assert.equal(checkSnapshot(next).anchor, auto.calendar.anchor)
    assert.ok(auto.calendar.matches.length > 0)
    assert.deepEqual(auto.rows.map(row => row.total), [20])

    const year = by(page, "region", "同期销售额")
    const current = await primary(year)
    const retry = by(year, "button", "重试对比时段")
    await retry.waitFor()
    const before = reads.length
    assert.equal(checkSnapshot(current).range.from, "2025-05-02")
    await retry.click()
    await headline(year).waitFor()
    assert.match(await headline(year).innerText(), /较上年同期 2025-05-02 · 2/)
    assert.equal(reads.length, before + 1)
    checkSnapshot(current)

    const empty = by(page, "region", "缺少基期")
    const snapshot = await primary(empty)
    await empty.getByText(/当前接口快照没有可用的对比记录/).first().waitFor()
    checkSnapshot(snapshot)
    assert.doesNotMatch(await empty.innerText(), /基期为 0|较上年同期/)

    const missing = by(page, "region", "缺少本期")
    await primary(missing)
    await missing.getByText("没有符合条件的数据。", { exact: true }).waitFor()
    // Editing inputs must not query the previous snapshot or ask for a date that is already set.
    const count = reads.length
    await compare.getByRole("textbox", { name: /渠道/ }).fill("changed")
    await compare.getByText(/当前显示上次结果，已暂停对比/).first().waitFor()
    assert.doesNotMatch(await compare.innerText(), /请选择明确的时间范围/)
    assert.equal(reads.length, count)

    // Losing permission in between the two reads must discard both periods and preserve the error.
    deny = true
    await primary(year, true)
    await year.getByText("没有权限读取此模块的数据。", { exact: true }).waitFor()
    assert.equal(await headline(year).count(), 0)
    assert.equal(await retry.count(), 0)
    assert.equal(reads.filter(r => r.componentId === "missing").length, 1)
    assert.deepEqual(errors, [])
}
