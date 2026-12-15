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
            queries: [
                { id: "wide", datasourceId: source.id, table: "wide", fields, limit: 200, orderBy: { field: "id", direction: "asc" } },
                { id: "series", datasourceId: source.id, table: "wide", fields: ["id", "field_1"], limit: 200,
                    orderBy: { field: "id", direction: "asc" } },
            ],
            components: [
                { id: "list", type: "table", title: "宽表", queryId: "wide",
                    columns: [{ field: "id", pin: "left" }, { field: "stamp", format: "datetime" }] },
                { id: "bars", type: "chart", title: "连续读数", queryId: "series", chartType: "bar", xField: "id", yField: "field_1" },
            ],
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
    assert.equal(await page.getByRole("columnheader").filter({ hasNot: page.getByRole("checkbox") }).count(), 100)
    await page.getByRole("checkbox", { name: "选择本页全部行" }).waitFor()
    console.log("200 × 100 page to last cell, ms", Date.now() - start)
    await last.scrollIntoViewIfNeeded()
    const scroller = page.locator('[data-slot="table-container"]')
    const layout = await scroller.evaluate((el) => {
        const outer = el.getBoundingClientRect()
        const selection = el.querySelector("tbody tr:last-child td").getBoundingClientRect()
        const pinned = el.querySelector("tbody tr:last-child td:nth-child(2)").getBoundingClientRect()
        return { left: selection.x - outer.x, gap: pinned.x - selection.right,
            top: el.querySelector("thead").getBoundingClientRect().y - outer.y, scroll: el.scrollLeft }
    })
    assert.ok(layout.scroll > 1000 && Math.abs(layout.left) <= 2 && Math.abs(layout.gap) <= 2 && Math.abs(layout.top) <= 2, JSON.stringify(layout))
    await page.getByText("共 201 条", { exact: true }).waitFor()
    const plot = page.getByRole("region", { name: "连续读数" }).locator("[data-chart]")
    const bars = plot.locator('path[data-series="bars"]')
    await bars.waitFor()
    assert.equal((await bars.getAttribute("d")).split("M").length - 1, 200)
    const chartWidth = await bars.evaluate((el) => el.getBBox().width)
    // Sidebar toggles should settle in one step even for a wide table, without replacing data.
    const cell = await last.elementHandle()
    const before = await scroller.evaluate((el) => el.clientWidth)
    const gap = page.locator('[data-slot="sidebar-gap"]')
    assert.equal(await gap.evaluate((el) => getComputedStyle(el).transitionProperty), "none")
    const reads = []
    page.on("request", (request) => {
        if (request.url().endsWith("/query")) reads.push(request.url())
    })
    await button("收起侧栏").click()
    assert.ok(await scroller.evaluate((el) => el.clientWidth) > before)
    await page.waitForFunction(([el, width]) => el.getBBox().width > width, [await bars.elementHandle(), chartWidth])
    await button("展开侧栏").click()
    assert.equal(await scroller.evaluate((el) => el.clientWidth), before)
    await button("展开 AI").click()
    assert.ok(await scroller.evaluate((el) => el.clientWidth) < before)
    await button("收起 AI").click()
    assert.equal(await scroller.evaluate((el) => el.clientWidth), before)
    assert.deepEqual(reads, [])
    assert.ok(await cell.evaluate((el) => el.isConnected))
    assert.ok(await scroller.evaluate((el) => el.scrollLeft > 1000 && el.scrollTop > 0))
    const surface = plot.getByRole("application")
    await page.mouse.move(1, 1)
    await surface.focus()
    await plot.getByText("field_1 · 2", { exact: true }).waitFor()
    await surface.press("ArrowRight")
    await plot.getByText("field_1 · 3", { exact: true }).waitFor()
    await button("下一页").click()
    await page.getByText("第 2 页 · 第 201 条", { exact: true }).waitFor()
    assert.equal(await page.locator("tbody tr").count(), 1)
    assert.equal(await page.getByRole("region", { name: "表格汇总" }).count(), 0)
    await button("首页").click()
    await page.getByText("第 1 页 · 第 1–200 条", { exact: true }).waitFor()
    // On a return visit the pager can show cached counts while the table is refreshing.
    const finalCell = page.locator("tbody tr").nth(199).locator("td").last()
    await finalCell.waitFor()
    assert.equal(await finalCell.textContent(), "297")
    assert.equal(await page.locator("tbody tr").count(), 200)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
