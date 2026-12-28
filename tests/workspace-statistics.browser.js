import { grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"

export default async function workspaceStatistics(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "指标验收库", engine: "sqlite", config: { path: paymentPath } })
    await grantFixture(page, origin, source.id)
    const payments = { datasourceId: source.id, table: "payments", operation: { id: "data.query", version: 2 }, parameters: { state: "PAID" } }
    const rows = { ...payments, id: "rows", fields: ["amount", "state", "paid_at"], sql: "SELECT amount, state, paid_at FROM payments WHERE state = :state ORDER BY amount" }
    const sum = { ...payments, id: "sum", fields: ["total"], sql: "SELECT SUM(amount) AS total FROM payments WHERE state = :state",
        annotations: { measures: [{ fn: "sum", field: "amount", as: "total" }] } }
    const amount = {
        id: "money", type: "metric", title: "支付金额", queryId: sum.id, field: "total",
        kpi: { target: 4000, baseline: 2000, warning: { operator: "gt", value: 2500 } },
    }
    const count = {
        id: "orders", type: "count", title: "支付笔数", queryId: rows.id,
        kpi: { target: 8, baseline: 5, warning: { operator: "lt", value: 4 } },
    }
    const detail = {
        id: "amountDetail", type: "detail", title: "最低支付金额", queryId: "amountRows",
        subview: { ownerId: amount.id, event: "inspect", mode: "drawer", title: "金额明细" },
        sections: [
            { title: "收款信息", fields: [{ field: "amount", label: "入账金额", format: { format: "currency", currency: "CNY", precision: 2 } }] },
            { title: "业务状态", fields: [{ field: "state", label: "交易状态" }] },
        ],
    }
    const second = {
        id: "orderDetail", type: "detail", title: "订单内容", queryId: "orderRows",
        subview: { ownerId: count.id, event: "inspect", mode: "dialog", title: "订单明细" },
    }
    const document = { version: 2, title: "支付概览", queries: [rows, sum, { ...rows, id: "amountRows" }, { ...rows, id: "orderRows" }], components: [amount, count, detail, second] }
    // A field that exists in SQLite but is absent from the selected projection must not become visible.
    const invalid = [
        { ...detail, sections: [{ title: "错误字段", fields: [{ field: "user_id", label: "不应读取" }] }] },
        { ...amount, kpi: { ...amount.kpi, openPanel: "missingPanel" } },
    ]
    for (const replacement of invalid) {
        const components = document.components.map(item => item.id === replacement.id ? replacement : item)
        const rejected = await page.request.post(origin + "/api/workspaces", { headers, data: { ...document, components } })
        assert.equal(rejected.status(), 400, "Invalid detail projection or panel target must not be saved")
    }
    const saved = await post("/api/workspaces", document)
    const workspace = origin + "/api/workspaces/" + saved.id
    const reads = new Set()
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === workspace + "/query") reads.add(request.postDataJSON().componentId)
    })
    await page.goto(origin + "/community?workspace=" + saved.id)
    const region = item => page.getByRole("region", { name: item.title, exact: true })
    const show = item => region(item).getByRole("button", { name: "查看明细", exact: true })
    const dialog = item => page.getByRole("dialog", { name: item.subview.title, exact: true })
    await region(amount).getByText(/^3,?000$/).waitFor()
    await region(count).getByText("4", { exact: true }).waitFor()
    assert.match(await region(amount).innerText(), /目标\s*4,?000 · 75\.0%/)
    assert.match(await region(amount).innerText(), /较基准 2,?000 · \+50\.0%/)
    assert.equal(await region(amount).getByRole("progressbar", { name: "目标进度" }).getAttribute("value"), "75")
    assert.match(await region(amount).innerText(), /超出预警范围/)
    assert.match(await region(count).innerText(), /目标\s*8 · 50\.0%/)
    assert.match(await region(count).innerText(), /较基准 5 · -20\.0%/)
    assert.doesNotMatch(await region(count).innerText(), /超出预警范围/, "An exact threshold is not below the threshold")
    assert.deepEqual(reads, new Set([amount.id, count.id]))

    await show(amount).click()
    const drawer = dialog(detail)
    for (const text of ["收款信息", "入账金额", "¥500.00", "业务状态", "交易状态", "PAID", "paid_at", "2026-05-01"]) {
        await drawer.getByText(text, { exact: true }).waitFor()
    }
    assert.ok(reads.has(detail.id) && !reads.has(second.id))
    await page.keyboard.press("Escape")
    await drawer.waitFor({ state: "hidden" })
    await show(count).click()
    await dialog(second).getByText("500", { exact: true }).waitFor()
    assert.ok(reads.has(second.id))
    await page.keyboard.press("Escape")
    await dialog(second).waitFor({ state: "hidden" })
    assert.deepEqual((await (await page.request.get(workspace)).json()).document, saved.document)
    assert.deepEqual(errors, [])
}
