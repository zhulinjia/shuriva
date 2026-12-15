import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableScale(page, origin) {
    const { button, errors, writes } = await openTable(page, origin)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const fields = ["id", "stamp", ...Array.from({ length: 98 }, (_, i) => "field_" + i)]
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" },
        data: {
            version: 2, title: "宽表",
            queries: [{ id: "wide", datasourceId: source.id, table: "wide", fields, limit: 200,
                orderBy: { field: "id", direction: "asc" } }],
            components: [{ id: "list", type: "table", title: "宽表", queryId: "wide",
                columns: [{ field: "id", pin: "left" }, { field: "stamp", format: "datetime" }] }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const start = Date.now()
    await page.goto(origin + "/community?workspace=" + id)
    const last = page.locator("tbody tr").last().locator("td").last()
    await last.waitFor()
    assert.equal(await last.textContent(), "297")
    assert.equal(await page.locator("tbody tr").count(), 200)
    assert.equal(await page.getByRole("columnheader").count(), 100)
    console.log("200 × 100 page to last cell, ms", Date.now() - start)
    await last.scrollIntoViewIfNeeded()
    const scroller = page.locator('[data-slot="table-container"]')
    const layout = await scroller.evaluate((el) => {
        const outer = el.getBoundingClientRect()
        return { left: el.querySelector("tbody tr:last-child td").getBoundingClientRect().x - outer.x,
            top: el.querySelector("thead").getBoundingClientRect().y - outer.y, scroll: el.scrollLeft }
    })
    assert.ok(layout.scroll > 1000 && Math.abs(layout.left) <= 2 && Math.abs(layout.top) <= 2, JSON.stringify(layout))
    await button("下一页").click()
    await page.getByText("第 2 页 · 第 201 条", { exact: true }).waitFor()
    assert.equal(await page.locator("tbody tr").count(), 1)
    await button("汇总").click()
    await page.getByLabel("汇总范围").selectOption("all")
    await page.getByLabel("汇总分组").selectOption("stamp")
    const stats = page.getByRole("region", { name: "表格汇总", exact: true })
    await stats.getByText(/仅展示前 200 组/).or(stats.getByRole("alert")).waitFor({ timeout: 8000 })
    assert.equal(await stats.getByRole("alert").count(), 0, await stats.innerText())
    const options = page.getByRole("button", { name: /^筛选此组 / })
    assert.equal(await options.count(), 200)
    assert.notEqual(await options.first().getAttribute("aria-label"), await options.nth(1).getAttribute("aria-label"))
    await options.nth(1).click()
    await page.getByText("第 1 页 · 第 1 条", { exact: true }).waitFor()
    assert.equal(await page.locator("tbody tr").count(), 1)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
