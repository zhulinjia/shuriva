import assert from "node:assert/strict"

export default async function assistantSubview(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const base = { datasourceId: source.id, table: "orders" }
    const saved = await post("/api/workspaces", {
        version: 2, title: "编辑明细",
        queries: [
            { ...base, id: "days", fields: ["day", "n"], groupBy: ["day"], timeBucket: { field: "placed_day", as: "day", unit: "day" },
                aggregates: [{ fn: "count", field: "id", as: "n" }] },
            { ...base, id: "records", fields: ["id", "reference"], orderBy: { field: "id", direction: "asc" }, limit: 2 },
        ],
        components: [
            { id: "daysChart", type: "chart", chartType: "line", queryId: "days", title: "每日订单", xField: "day", yField: "n",
                time: { unit: "day", range: { type: "fixed", from: "2026-05-17", to: "2027-03-12" }, fill: "gap" } },
            { id: "mainList", type: "table", queryId: "records", title: "原列表" },
        ],
    })
    const url = origin + "/api/workspaces/" + saved.id
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const main = page.getByRole("region", { name: "原列表", exact: true })
    const selected = main.getByLabel("选择第 1 行", { exact: true })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await main.getByRole("button", { name: "下一页" }).click()
    await main.getByText("SO-03", { exact: true }).waitFor()
    await selected.check()
    if (!await editor.isVisible()) await button("展开 AI").click()
    const writes = []
    page.on("request", req => {
        if (req.method() === "PUT" && req.url() === url) writes.push(req)
    })
    for (const text of ["点击每日订单查看抽屉列表", "里面的列表数据字段要用中文显示", "把单号放第一列"]) {
        await editor.fill(text)
        const write = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await button("发送").click()
        const response = await write
        assert.ok(response.ok())
        const { document } = await response.json()
        assert.deepEqual(document.components.slice(0, 2), saved.document.components)
        assert.deepEqual(document.queries.slice(0, 2), saved.document.queries)
        assert.equal(document.components.length, 3)
        await page.getByText("已自动保存", { exact: true }).waitFor()
        await main.getByText("SO-03", { exact: true }).waitFor()
        assert.ok(await selected.isChecked())
    }
    const dot = page.locator(".recharts-line-dot").nth(1)
    const bounds = await dot.boundingBox()
    assert.ok(bounds)
    await dot.hover()
    await page.locator(".recharts-active-dot circle").first().waitFor()
    // The left edge overlaps the previous missing day on this 300-day axis.
    await page.mouse.click(bounds.x + 1, bounds.y + bounds.height / 2)
    const drawer = page.getByRole("dialog")
    await drawer.waitFor()
    await drawer.locator("thead th").first().waitFor()
    await drawer.getByRole("cell", { name: "SO-10", exact: true }).waitFor()
    assert.deepEqual(await drawer.locator("thead th").allTextContents().then(items => items.filter(Boolean)), ["单号", "编号", "状态", "日期"])
    await page.keyboard.press("Escape")
    await drawer.waitFor({ state: "hidden" })
    await editor.fill("改页面原列表的名称")
    await button("发送").click()
    await page.getByText(/本次将修改明细表以外的内容/).waitFor()
    await page.keyboard.press("Escape")
    assert.equal(writes.length, 3)
    assert.ok(await selected.isChecked())
}
