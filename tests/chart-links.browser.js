import { grantFixture } from "./fixtures/browser-access.js"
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
    await grantFixture(page, origin, source.id)
    const other = await post("/api/datasources", { name: "另一个支付库", engine: "sqlite", config: { path: relatedPath } })
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "payments", limit: 100 }
    const groups = {
        ...base, id: "states", fields: ["state", "attempts"], sql: "SELECT state, COUNT(payment_id) AS attempts FROM payments GROUP BY state ORDER BY attempts DESC",
        annotations: { dimensions: ["state"], measures: [{ fn: "count", field: "payment_id", as: "attempts" }] },
    }
    const amounts = {
        ...base, id: "amounts", fields: ["period", "total"], timeAxis: { field: "paid_at", as: "period", unit: "day" },
        sql: "SELECT DATE(paid_at) AS period, SUM(amount) AS total FROM payments WHERE amount >= :min GROUP BY DATE(paid_at) ORDER BY period",
        parameters: { min: 600 }, annotations: { dimensions: ["period"], measures: [{ fn: "sum", field: "amount", as: "total" }] },
    }
    const rows = {
        ...base, id: "payments", fields: ["payment_id", "state", "amount"], identity: "payment_id",
        sql: "SELECT payment_id, state, amount FROM payments WHERE amount >= :min ORDER BY amount", parameters: { min: 600 }, limit: 1,
    }
    const details = { ...base, id: "details", fields: ["payment_id", "user_id", "state", "amount"],
        identity: "payment_id", sql: "SELECT payment_id, user_id, state, amount FROM payments" }
    const states = {
        id: "status", title: "状态分布", type: "chart", chartType: "bar", queryId: "states",
        xField: "state", yField: "attempts",
    }
    const trend = {
        id: "trend", title: "申请趋势", type: "chart", chartType: "bar", queryId: "amounts",
        xField: "period", yField: "total", time: { unit: "month" },
    }
    const table = { id: "list", title: "申请列表", type: "table", queryId: "payments" }
    const detail = {
        id: "selected", title: "申请详情", type: "detail", queryId: details.id,
        rowFrom: { componentId: table.id, keyField: "payment_id" },
    }
    const subset = { ...rows, id: "stateRows" }
    const child = { ...table, id: "stateList", title: "分组记录", queryId: subset.id,
        subview: { ownerId: states.id, title: "状态明细", event: "point", mode: "drawer" } }
    const childDetail = { ...detail, id: "stateDetail", queryId: subset.id, rowFrom: { ...detail.rowFrom, componentId: child.id } }
    const initial = {
        version: 3, title: "状态明细", queries: [groups, amounts, rows, details, subset], components: [states, trend, table, detail, child, childDetail],
        layout: { type: "container", id: "root", direction: "vertical", children: [
            { id: "charts", type: "container", direction: "horizontal", wrap: true,
                children: [states, trend].map(item => ({ type: "component", componentId: item.id, basis: 300 })) },
            { type: "component", componentId: table.id },
        ] },
    }
    const preview = await post("/api/workspaces/preview", { document: initial, componentId: child.id,
        params: { link: { componentId: states.id, value: "FAILED" } } })
    assert.deepEqual(preview.rows, [{ payment_id: 3, state: "FAILED", amount: 9000 }])
    const saved = await post("/api/workspaces", initial)
    const workspace = origin + "/api/workspaces/" + saved.id
    const endpoint = workspace + "/query"

    const guest = await page.context().browser().newContext()
    try {
        const denied = await guest.request.post(endpoint, { headers, data: {
            revision: saved.revision, componentId: child.id, params: { link: { componentId: states.id, value: "PAID" } },
        } })
        assert.equal(denied.status(), 401)
        assert.equal((await denied.json()).rows, undefined)
    } finally {
        await guest.close()
    }

    // Both isolated databases contain payments(state, amount). Identical column names never grant a cross-source link.
    for (const invalid of [
        { queries: [groups, amounts, rows, details, { ...subset, datasourceId: other.id }] },
        { queries: [groups, amounts, rows, details], components: [{ ...states, links: ["list"] }, trend, table, detail] },
        { components: [{ ...states, links: ["status"] }, trend, table, detail, child, childDetail] },
        { components: [{ ...states, links: ["trend"] }, { ...trend, links: ["list"] }, table, detail, child, childDetail] },
        { components: [{ ...states, links: ["list", "list"] }, trend, table, detail, child, childDetail] },
    ]) {
        const response = await page.request.put(workspace, {
            headers, data: { revision: saved.revision, document: { ...initial, ...invalid } },
        })
        assert.equal(response.status(), 400, "An invalid chart link must not be saved")
    }
    for (const link of [
        { componentId: states.id, value: "PAID" },
        { componentId: "trend", value: "2026-05-01", chart: { unit: "month" } },
        { componentId: "status", value: "PAID", field: "amount" },
    ]) {
        const response = await page.request.post(endpoint, {
            headers, data: { revision: saved.revision, componentId: "list", params: { link } },
        })
        assert.equal(response.status(), 400)
        assert.equal((await response.json()).rows, undefined)
    }
    const peer = await page.request.post(endpoint, {
        headers, data: { revision: saved.revision, componentId: detail.id,
            params: { rowKey: 3, link: { componentId: states.id, value: "PAID" } } },
    })
    assert.equal(peer.status(), 400)
    // A selected key cannot bypass either the chart condition (3) or the table's fixed threshold (4).
    for (const rowKey of [3, 4]) {
        const params = { rowKey, link: { componentId: states.id, value: "PAID" } }
        const result = await post("/api/workspaces/" + saved.id + "/query", {
            revision: saved.revision, componentId: childDetail.id, params,
        })
        assert.deepEqual(result.rows, [])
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
    // The owned drawer reads its own group without changing the public list or trend.
    const drawer = page.getByRole("dialog", { name: /状态明细/ })
    async function checkGroups(chart, revision) {
        await count(4)
        await cell(600).waitFor()
        await bars(targetChart).first().waitFor()
        await pager.getByRole("button", { name: "末页" }).click()
        await cell(9000).waitFor()
        for (const [index, state, first] of [[0, "PAID", 600], [1, "FAILED", 9000]]) {
            const before = reads.length
            await bars(chart).nth(index).click()
            await drawer.getByRole("cell", { name: state, exact: true }).waitFor()
            await drawer.getByRole("cell", { name: String(first), exact: true }).waitFor()
            await page.keyboard.press("Escape")
            await drawer.waitFor({ state: "hidden" })
            await cell(9000).waitFor()
            await count(4)
            assert.equal(await chart.getByRole("button", { name: "清除联动", exact: true }).count(), 0)
            const requests = reads.slice(before)
            assert.ok(requests.length > 0)
            for (const request of requests) {
                assert.equal(request.revision, revision)
                assert.equal(request.componentId, child.id)
                assert.deepEqual(request.params.link, { componentId: states.id, value: state })
            }
        }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await checkGroups(sourceChart, saved.revision)
    assert.deepEqual(writes, [])
    assert.deepEqual((await (await page.request.get(workspace)).json()).document, saved.document)

    await sourceChart.getByRole("button", { name: "更多图表操作" }).click()
    await page.getByRole("button", { name: "图表设置", exact: true }).click()
    const settings = page.getByRole("dialog", { name: "图表设置", exact: true })
    const title = "支付状态分布"
    await settings.getByLabel("图表标题", { exact: true }).fill(title)
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === workspace && r.request().method() === "PUT"),
        settings.getByRole("button", { name: "应用设置", exact: true }).click(),
    ])
    assert.ok(response.ok(), await response.text())
    const edited = await response.json()
    const expected = structuredClone(saved.document)
    expected.components.find(c => c.id === states.id).title = title
    assert.deepEqual(edited.document, expected)
    await page.reload()
    await checkGroups(region(title), edited.revision)
    assert.deepEqual((await (await page.request.get(workspace)).json()).document, expected)
    assert.deepEqual(writes, [workspace])
    assert.deepEqual(errors, [])
}
