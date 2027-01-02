import assert from "node:assert/strict"

export default async function apiSubviews(page, origin) {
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
    const operation = {
        enabled: true, ai: true, automatic: false, kind: "read", method: "GET", id: "directory", name: "订单", path: "/groups",
        inputs: [{ key: "category", type: "string", label: "分类", required: true }], page: { kind: "none" }, result: ["items"],
        fields: ["state", "name", "amount"].map(key => ({ key, type: key === "amount" ? "integer" : "string", path: [key] })),
    }
    const { id } = await send("datasources/api", { revision: 0,
        source: { name: "订单接口", engine: "rest", endpoint, auth: { kind: "none" }, operations: [operation] } })
    const { revisions } = await send("datasources/" + id + "/api", undefined, "GET")
    const base = { datasourceId: id, table: "directory", api: { revision: revisions.directory }, operation: { id: "data.query", version: 2 } }
    const detail = { ...base, fields: ["name"], sql: "SELECT name FROM directory", limit: 1 }
    const ws = await send("workspaces", { version: 3, title: "订单概览", queries: [
        { ...base, id: "trend", fields: ["state", "total"], sql: "SELECT state, SUM(amount) AS total FROM directory GROUP BY state ORDER BY state DESC",
            annotations: { dimensions: ["state"], measures: [{ field: "amount", fn: "sum", as: "total" }] } },
        { ...base, id: "paid", fields: ["amount"], sql: "SELECT amount FROM directory" },
        { ...detail, id: "records" }, { ...detail, id: "payments" },
    ], components: [
        { id: "chart", title: "分类汇总", type: "chart", chartType: "bar", xField: "state", yField: "total", queryId: "trend" },
        { id: "card", title: "大额笔数", type: "count", queryId: "paid", filters: [{ field: "amount", operator: "gte", value: 30 }] },
        { id: "rows", title: "订单列表", type: "table", queryId: "records",
            subview: { ownerId: "chart", mode: "drawer", event: "point", title: "分类明细" } },
        { id: "paidRows", title: "大额列表", type: "table", queryId: "payments",
            subview: { ownerId: "card", mode: "drawer", event: "inspect", title: "金额明细" } },
    ] })
    const reads = []
    const errors = []
    const apiRead = "/api/workspaces/api/read"
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", req => {
        if (req.url().endsWith(apiRead)) reads.push(req.postDataJSON())
        if (req.url().startsWith(endpoint) || req.url().endsWith("/query")) errors.push("incorrect transport")
    })
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const click = (parent, name) => by(parent, "button", name).click()
    const region = name => by(page, "region", name)
    async function load(owner) {
        await owner.getByRole("textbox", { name: /分类/ }).fill("daily")
        const response = page.waitForResponse(r => r.url().endsWith(apiRead))
        await click(owner, "读取数据")
        const result = await response
        assert.ok(result.ok(), await result.text())
        return (await result.json()).snapshotId
    }
    await page.goto(origin + "/community?workspace=" + ws.id)
    const chart = region("分类汇总")
    const chartId = await load(chart)
    const bars = chart.locator(".recharts-bar-rectangle path")
    await bars.nth(1).waitFor()
    assert.deepEqual(reads.map(r => r.componentId), ["chart"])
    await bars.first().click()
    const drawer = page.getByRole("dialog", { name: /分类明细/ })
    const rows = region("订单列表")
    await by(rows, "cell", "Alpha").waitFor()
    await rows.getByText("共 2 条", { exact: true }).waitFor()
    await click(rows, "下一页")
    await by(rows, "cell", "Beta").waitFor()
    assert.equal(await rows.getByLabel(/分类/).count(), 0)
    await page.keyboard.press("Escape")
    await drawer.waitFor({ state: "hidden" })
    const card = region("大额笔数")
    const cardId = await load(card)
    await card.getByText("1", { exact: true }).waitFor()
    await click(card, "查看明细")
    await by(region("大额列表"), "cell", "Gamma").waitFor()
    const details = reads.filter(r => r.componentId === "rows" || r.componentId === "paidRows")
    assert.ok(details.length >= 3)
    for (const read of details) {
        assert.ok(read.snapshotId && read.snapshotId === (read.componentId === "rows" ? chartId : cardId))
        assert.deepEqual(read.params.inputs, { category: "daily" })
        assert.ok(!read.automatic && !read.refresh)
        if (read.componentId === "rows") assert.equal(read.runtime.link.value, "Open")
    }
    assert.deepEqual(errors, [])
}
