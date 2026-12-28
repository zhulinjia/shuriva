import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableScale(page, origin) {
    const { button, checkbox, errors, writes } = await openTable(page, origin)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const fields = ["id", "stamp", ...Array.from({ length: 98 }, (_, i) => "field_" + i)]
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" },
        data: {
            version: 2, title: "宽表",
            queries: [
                { id: "wide", datasourceId: source.id, table: "wide", fields, limit: 200, operation: { id: "data.query", version: 2 },
                    sql: "SELECT " + fields.join(", ") + " FROM wide ORDER BY id", identity: "id" },
                {
                    id: "series",
                    datasourceId: source.id,
                    table: "wide",
                    fields: ["id", "field_1"],
                    limit: 200,
                    operation: { id: "data.query", version: 2 },
                    sql: "SELECT id, field_1 FROM wide ORDER BY id ASC",
                },
            ],
            components: [
                { id: "list", type: "table", title: "宽表", queryId: "wide",
                    columns: [
                        { field: "id", pin: "left", width: 96 }, { field: "stamp", format: "datetime", width: 240 },
                        { field: "field_0", group: "初始读数", width: 120 }, { field: "field_1", group: "初始读数", width: 180 },
                        { field: "field_97", pin: "right", width: 136 },
                    ] },
                { id: "bars", type: "chart", title: "连续读数", queryId: "series", chartType: "bar", xField: "id", yField: "field_1" },
            ],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    // Exercise the first commit before Playwright's actionability checks can
    // wait out the whole mount. Preserve the real checkbox for subsequent checks.
    await page.addInitScript(() => {
        const observer = new MutationObserver(() => {
            const pending = document.querySelector("tr[data-pending-row]")
            if (!pending) return
            observer.disconnect()
            const first = document.querySelector('tbody [role="checkbox"]')
            const edge = pending.previousElementSibling.cells[1]
            const index = pending.sectionRowIndex
            const height = pending.getBoundingClientRect().height
            const key = (target, name, shiftKey = false) => target.dispatchEvent(new KeyboardEvent("keydown",
                { key: name, shiftKey, bubbles: true, cancelable: true }))
            key(first, "Tab")
            key(edge, "ArrowDown")
            key(document.querySelector('select[aria-label="每页条数"]'), "Tab", true)
            window.initialBatch = {
                tail: Boolean(document.querySelector("tbody tr:last-child td")),
                first, height, index, focused: document.activeElement === document.querySelector("tbody").rows[index].cells[1],
                remaining: document.querySelectorAll("tr[data-pending-row]").length,
            }
            document.querySelector('thead [role="checkbox"]').click()
        })
        observer.observe(document, { subtree: true, childList: true })
    })
    const start = Date.now()
    await page.goto(origin + "/community?workspace=" + id)
    const last = page.locator("tbody:not([aria-busy]) tr:last-child td:last-child")
    await last.waitFor()
    assert.equal(await last.textContent(), "297")
    assert.equal(await page.locator("tbody tr").count(), 200)
    assert.equal(await page.locator("thead tr:last-child").getByRole("columnheader").filter({ hasNot: page.getByRole("checkbox") }).count(), 100)
    const all = checkbox("选择本页全部行")
    const first = checkbox("选择第 1 行")
    const final = checkbox("选择第 200 行")
    await all.waitFor()
    console.log("200 × 100 page to last cell, ms", Date.now() - start)
    const batch = await first.evaluate(el => {
        const { first, ...info } = window.initialBatch
        return { ...info, preserved: first === el }
    })
    assert.ok(batch.height > 0 && batch.index > 0 && batch.remaining > 0 && batch.preserved && batch.focused && batch.tail, JSON.stringify(batch))
    assert.equal(await page.locator("tr[data-pending-row],tbody[aria-busy=true]").count(), 0)
    assert.equal(await final.getAttribute("aria-checked"), "true")
    assert.ok(await all.locator("svg").isVisible())
    await all.click()
    assert.equal(await final.getAttribute("aria-checked"), "false")
    await first.press("Space")
    assert.ok(await first.evaluate(el => el === document.activeElement))
    assert.ok(await first.locator("svg").isVisible())
    assert.equal(await all.getAttribute("aria-checked"), "mixed")
    assert.ok(await all.locator("span[aria-hidden]").isVisible())
    await final.click({ modifiers: ["Shift"] })
    assert.equal(await all.getAttribute("aria-checked"), "true")
    await all.click()
    assert.equal(await first.getAttribute("aria-checked"), "false")
    assert.equal(await first.locator("svg").isVisible(), false)
    const text = await page.locator("tbody tr").first().evaluate(row => {
        const range = document.createRange()
        range.setStart(row.cells[3], 0)
        range.setEnd(row.cells[4], 1)
        const selection = window.getSelection()
        selection.removeAllRanges()
        selection.addRange(range)
        const value = selection.toString()
        selection.removeAllRanges()
        return value
    })
    assert.equal(text, "1\t2")
    await page.locator("tbody tr:last-child td:nth-last-child(2)").scrollIntoViewIfNeeded()
    const scroller = page.locator('[data-slot="table-container"]')
    const layout = await scroller.evaluate((el) => {
        const outer = el.getBoundingClientRect()
        const selection = el.querySelector("tbody tr:last-child td").getBoundingClientRect()
        const pinned = el.querySelector("tbody tr:last-child td:nth-child(2)").getBoundingClientRect()
        const header = el.querySelector("thead tr:last-child")
        const row = el.querySelector("tbody tr:last-child")
        const aligned = [...header.cells].every((head, i) => {
            const cell = row.cells[i].getBoundingClientRect()
            const label = head.getBoundingClientRect()
            return Math.abs(cell.left - label.left) <= 1 && Math.abs(cell.width - label.width) <= 1
        })
        return { aligned, groupWidth: el.querySelector("th[colspan='2']").offsetWidth,
            right: outer.left + el.clientWidth - row.cells[100].getBoundingClientRect().right,
            left: selection.x - outer.x, gap: pinned.x - selection.right,
            top: el.querySelector("thead").getBoundingClientRect().y - outer.y, scroll: el.scrollLeft }
    })
    assert.ok(layout.aligned && layout.groupWidth === 300 && Math.abs(layout.right) <= 2, JSON.stringify(layout))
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
    await page.evaluate(() => {
        const observer = new MutationObserver(() => {
            if (!document.querySelector("tr[data-pending-row]")) return
            window.returnedInBatches = true
            observer.disconnect()
        })
        observer.observe(document, { subtree: true, childList: true })
    })
    await button("首页").click()
    await page.getByText("第 1 页 · 第 1–200 条", { exact: true }).waitFor()
    // On a return visit the pager can show cached counts while the table is refreshing.
    const finalCell = page.locator("tbody:not([aria-busy]) tr").nth(199).locator("td").last()
    await finalCell.waitFor()
    assert.equal(await finalCell.textContent(), "297")
    assert.equal(await page.evaluate(() => window.returnedInBatches), true)
    assert.equal(await page.locator("tbody tr").count(), 200)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
