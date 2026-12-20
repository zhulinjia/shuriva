import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableRevision(page, origin) {
    page.setDefaultTimeout(15_000)
    await page.setViewportSize({ width: 1280, height: 500 })
    const { button, cell, checkbox, errors, writes } = await openTable(page, origin)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const headers = { origin, "x-shuriva-request": "1" }
    const resource = origin + "/api/datasources/" + source.id
    const { preferences } = await (await page.request.get(resource + "/schema")).json()
    const policy = await page.request.put(resource + "/metadata", {
        headers, data: { ...preferences, access: { tables: [
            { name: "orders", columns: [{ name: "status", defaultVisible: false }] },
        ] } },
    })
    assert.ok(policy.ok(), await policy.text())
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "订单",
            queries: [{ id: "orders", datasourceId: source.id, table: "orders", fields: ["id", "reference", "status"],
                limit: 20, orderBy: { field: "id", direction: "asc" } }],
            components: [
                { id: "list", type: "table", title: "订单", queryId: "orders" },
                { id: "selected", type: "detail", title: "订单详情", queryId: "orders",
                    rowFrom: { componentId: "list", keyField: "id" } },
            ],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    await page.goto(origin + "/community?workspace=" + id)
    await cell("SO-01").waitFor()
    const total = page.getByText("共 13 条", { exact: true })
    await total.waitFor()
    const heading = page.locator("main h2").filter({ hasText: /^订单$/ })
    assert.equal(await heading.count(), 1)
    assert.equal(await heading.isVisible(), false)
    const hidden = page.locator('thead th[aria-label="status"]')
    assert.equal(await hidden.count(), 0)
    for (const name of ["id", "reference"]) {
        await page.getByRole("separator", { name: "调整列宽 " + name, exact: true }).press("End")
    }
    const selected = checkbox("选择第 1 行")
    await selected.click()
    const table = await page.locator("table").elementHandle()
    const viewport = page.locator('[data-slot="table-container"]')
    const position = () => viewport.evaluate(el => [el.scrollLeft, el.scrollTop, el.clientHeight])
    await viewport.evaluate(el => el.scrollTo(100, 90))
    const before = await position()
    assert.ok(before[0] && before[1])
    const gate = Promise.withResolvers()
    const reads = []
    const path = origin + "/api/workspaces/" + id
    await page.route(path + "/query", async route => {
        reads.push(route.request().postDataJSON())
        await gate.promise
        await route.continue()
    })
    try {
        await button("修改工作台标题").click()
        await page.getByLabel("工作台标题", { exact: true }).fill("全部订单")
        await button("应用标题").click()
        await page.locator('table[aria-busy="true"] tbody:empty').waitFor({ state: "attached" })
        assert.ok(await table.evaluate(el => el.isConnected))
        assert.equal(await page.locator("tbody tr, [data-copy-column], [data-slot=skeleton]").count(), 0)
        assert.equal(await total.count(), 0)
        assert.equal(await hidden.count(), 0)
        assert.equal(await button("复制所选").count(), 0)
        assert.deepEqual(await position(), before)
    } finally {
        gate.resolve()
    }
    await cell("SO-01").waitFor()
    await total.waitFor()
    assert.ok(await table.evaluate(el => el.isConnected))
    assert.ok(await heading.isVisible())
    assert.equal(await hidden.count(), 0)
    assert.deepEqual(await position(), before)
    assert.ok(await selected.isChecked())
    assert.equal(reads.length, 1)
    assert.equal(reads[0].revision, 2)
    assert.deepEqual(writes, [path])
    assert.deepEqual(errors, [])
}
