import assert from "node:assert/strict"

async function cursor(control, expected = "pointer") {
    const actual = await control.evaluate(element => getComputedStyle(element).cursor)
    assert.equal(actual, expected, control.toString())
}

async function checkCreation(page, origin) {
    const button = name => page.getByRole("button", { name, exact: true })
    await page.goto(origin + "/community")
    await cursor(button("收起侧栏"))
    await cursor(page.locator('[data-sidebar="rail"]'))
    await cursor(button("创建工作台"))
    await cursor(button("创建工作台").locator("svg"))
    await button("创建工作台").click()
    await cursor(page.getByRole("textbox", { name: "描述你想完成的业务任务" }), "text")
    await cursor(page.getByLabel("生成模型", { exact: true }))
    await cursor(button("发送"))
    await button("定制趋势分析模板").click()
    await cursor(page.getByText("建图后如何查看明细？"))
    await button("选择数据源").click()
    const confirm = button("确认选择")
    const checkbox = page.getByLabel("选择 验收测试库", { exact: true })
    await cursor(checkbox)
    await cursor(checkbox.locator("xpath=ancestor::label"))
    assert.ok(await confirm.isDisabled())
    assert.notEqual(await confirm.evaluate(el => getComputedStyle(el).cursor), "pointer")
    await checkbox.check()
    await cursor(confirm)
    await confirm.click()
}

async function createDashboard(page, origin, headers) {
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "records" }
    const chart = { type: "chart", queryId: "groups", xField: "status", yField: "n" }
    const saved = await page.request.post(origin + "/api/workspaces", { headers, data: {
        version: 3, title: "光标验收",
        queries: [
            { ...base, id: "groups", fields: ["status", "n"], sql: "SELECT status, COUNT(id) AS n FROM records GROUP BY status",
                annotations: { dimensions: ["status"], measures: [{ fn: "count", field: "id", as: "n" }] } },
            { ...base, id: "records", fields: ["id", "status"], sql: "SELECT id, status FROM records", identity: "id" },
        ],
        components: [
            { ...chart, id: "pie", title: "点击查看", chartType: "pie" },
            { ...chart, id: "donut", title: "仅供查看", chartType: "donut" },
            { id: "rows", type: "table", title: "分组明细", queryId: "records",
                subview: { ownerId: "pie", event: "point", mode: "drawer", title: "状态明细" } },
        ],
    } })
    assert.equal(saved.status(), 201, await saved.text())
}

export default async function actionCursors(page, origin) {
    page.setDefaultTimeout(10000)
    const headers = { origin, "x-shuriva-request": "1" }
    assert.ok((await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })).ok())
    await checkCreation(page, origin)
    await createDashboard(page, origin, headers)
    await page.goto(origin + "/community")
    const list = page.getByRole("list", { name: "工作台列表" })
    const card = list.getByRole("button", { name: "光标验收", exact: true })
    await cursor(card)
    await list.getByRole("button", { name: "管理工作台 光标验收" }).click()
    await cursor(page.getByRole("menuitem", { name: "设置分组" }))
    await page.keyboard.press("Escape")
    await card.click()
    const pie = page.locator('[data-special-plot="pie"]')
    const point = pie.locator("[data-plot-point]").first()
    await cursor(point)
    await cursor(pie.locator("[data-plot-slice]").first())
    await cursor(pie.locator("[data-plot-tooltip]"), "auto")
    await cursor(page.locator('[data-special-plot="donut"] [data-plot-slice]').first(), "auto")
    await point.click()
    await page.getByRole("dialog", { name: /状态明细/ }).waitFor()
    await cursor(page.getByRole("button", { name: "id", exact: true }))
    await cursor(page.getByRole("separator", { name: "调整列宽 id", exact: true }), "col-resize")
}
