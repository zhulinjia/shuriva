import { grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"

export default async function panels(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "容器验收", engine: "sqlite", config: { path: paymentPath } })
    await grantFixture(page, origin, source.id)
    const query = {
        id: "q",
        datasourceId: source.id,
        table: "payments",
        fields: ["state", "amount"],
        limit: 10,
        operation: { id: "data.query", version: 2 },
        sql: "SELECT state, amount FROM payments",
    }
    const item = id => ({ id, type: "count", queryId: "q", title: "记录数" + id })
    const leaf = (componentId, tab) => ({ type: "component", componentId, tab })
    const panels = [
        { id: "group", mode: "group", title: "支付", children: [leaf("first", "汇总"), leaf("second", "另一组")] },
        { id: "drawer", mode: "drawer", title: "打开侧栏", children: [leaf("side")] },
        { id: "dialog", mode: "dialog", title: "打开弹窗", children: [leaf("popup")] },
        { id: "collapse", mode: "collapse", title: "其他统计", children: [leaf("fold")] },
    ].map(p => ({ ...p, type: "panel", text: "<b>仅统计当前来源</b>" }))
    const components = panels.flatMap(p => p.children.map(child => item(child.componentId)))
    const layout = { type: "container", id: "root", direction: "vertical", children: panels }
    const document = { version: 3, title: "页面布局", queries: [query], components, layout }
    const rejected = await page.request.post(origin + "/api/workspaces", { headers, data: {
        ...document, components: [...components, item("bad")],
        layout: { ...layout, children: [...panels, { ...panels[0], title: "不一致", children: [leaf("bad")] }] },
    } })
    assert.equal(rejected.status(), 400)
    const retired = await page.request.post(origin + "/api/workspaces", { headers, data: {
        ...document, components: [{ ...components[0], kpi: { openPanel: "drawer" } }, ...components.slice(1)],
    } })
    assert.equal(retired.status(), 400, "Only the panel itself can open its drawer")
    const saved = await post("/api/workspaces", document)
    const reads = new Set()
    page.on("request", request => {
        if (request.url().endsWith("/" + saved.id + "/query")) reads.add(request.postDataJSON().componentId)
    })
    await page.goto(origin + "/community?workspace=" + saved.id)
    const check = async (id) => {
        await page.getByText("记录数" + id, { exact: true }).first().waitFor()
        assert.ok(reads.has(id), id)
    }
    await page.getByText("<b>仅统计当前来源</b>", { exact: true }).waitFor()
    await check("first")
    assert.deepEqual([...reads], ["first"])
    await page.getByRole("tab", { name: "另一组" }).click()
    await check("second")
    for (const panel of panels.slice(1)) {
        const id = panel.children[0].componentId
        assert.ok(!reads.has(id))
        await page.getByRole("button", { name: panel.title, exact: true }).click()
        await check(id)
        if (panel.mode !== "collapse") await page.keyboard.press("Escape")
    }
    // A closed drawer or inactive tab unmounts its table. On return, page two must
    // still belong to the filtered result, not to the original five records.
    const grouped = await post("/api/workspaces", {
        version: 3, title: "分组查询保留",
        layout: { ...layout, children: [{ type: "panel", id: "drawer", mode: "drawer", title: "查看流水",
            children: [leaf("records", "明细"), leaf("count", "数量")] }] },
        queries: [{ ...query, fields: ["payment_id", "user_id", "state"], limit: 2,
            sql: "SELECT payment_id, user_id, state FROM payments ORDER BY payment_id", identity: "payment_id" }],
        components: [
            { type: "table", id: "records", title: "流水明细", queryId: "q" },
            { type: "count", id: "count", title: "支付记录数", queryId: "q" },
        ],
    })
    await page.goto(origin + "/community?workspace=" + grouped.id)
    const trigger = page.getByRole("button", { name: "查看流水", exact: true })
    const drawer = page.getByRole("dialog", { name: "查看流水" })
    const search = drawer.getByLabel("搜索表格")
    const last = drawer.getByRole("cell", { name: "member-only-104" })
    const verify = async () => {
        await last.waitFor()
        assert.equal(await search.inputValue(), "PAID")
        assert.equal(await drawer.getByRole("cell", { name: "FAILED" }).count(), 0)
    }
    await trigger.click()
    await search.fill("PAID")
    await search.press("Enter")
    await drawer.getByText(/共 4 条/).waitFor()
    await drawer.getByRole("button", { name: "下一页" }).click()
    await verify()
    await drawer.getByRole("tab", { name: "数量" }).click()
    await drawer.getByText("支付记录数", { exact: true }).waitFor()
    await drawer.getByRole("tab", { name: "明细" }).click()
    await verify()
    await page.keyboard.press("Escape")
    await drawer.waitFor({ state: "hidden" })
    await trigger.click()
    await verify()
}
