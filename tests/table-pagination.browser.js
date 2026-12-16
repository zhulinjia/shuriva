import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"
import { openTable } from "./fixtures/table-page.js"

export default async function tablePagination(page, origin) {
    await page.clock.install()
    await page.setViewportSize({ width: 1440, height: 820 })
    const { button, cell, errors, writes } = await openTable(page, origin)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" },
        data: {
            version: 2, title: "分页验收",
            queries: [{ id: "q", datasourceId: source.id, table: "orders", fields: ["id", "reference", "status"],
                filters: [{ field: "visible", operator: "eq", value: 1 }], limit: 1, orderBy: { field: "id", direction: "asc" } }],
            components: [{ id: "list", type: "table", title: "订单", queryId: "q" }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const endpoint = origin + "/api/workspaces/" + id + "/query"
    const pager = page.getByRole("navigation", { name: "表格分页" })
    const jump = pager.getByLabel("跳转页码")
    const size = pager.getByLabel("每页条数")
    const total = (n) => pager.getByText("共 " + n + " 条", { exact: true }).waitFor()
    const go = async (number) => {
        await jump.fill(String(number))
        await jump.press("Enter")
    }
    const pages = []
    const counts = []
    const held = Promise.withResolvers()
    let fail = false
    let rejectPage = false
    await page.route(endpoint, async (route) => {
        const request = route.request()
        const params = request.postDataJSON().params
        if (request.headers()["x-shuriva-page-info"] !== "total") {
            pages.push(params)
            if (rejectPage && params.offset === 1) {
                return route.fulfill({ status: 400, json: { error: "query_result_too_large" } })
            }
            return route.continue()
        }
        counts.push(params)
        if (counts.length === 1) await held.promise
        if (fail) return route.fulfill({ status: 503, json: { error: "count unavailable" } })
        return route.continue()
    })
    try {
        await page.goto(origin + "/community?workspace=" + id)
        await cell("SO-01").waitFor()
        await pager.getByText("正在统计…").waitFor()
        const first = page.getByRole("checkbox", { name: "选择第 1 行", exact: true })
        await first.click()
        await button("清空选择").waitFor()
        await button("下一页").click()
        await cell("SO-02").waitFor()
        assert.equal(await first.isChecked(), false)
        assert.equal(await button("清空选择").count(), 0)
    } finally {
        held.resolve()
    }
    await total(12)
    await pager.getByText("· 12 页", { exact: true }).waitFor()
    await button("第 4 页").click()
    await cell("SO-04").waitFor()
    const before = pages.length
    await go("13")
    await pager.getByRole("alert").waitFor()
    assert.equal(pages.length, before)
    await go("8")
    await cell("SO-08").waitFor()
    assert.equal(pages.at(-1).offset, 7)
    await button("末页").click()
    await cell("SO-12").waitFor()
    assert.ok(await button("下一页").isDisabled())
    await button("首页").click()
    await cell("SO-01").waitFor()
    await size.selectOption("10")
    await cell("SO-10").waitFor()
    await pager.getByText("· 2 页", { exact: true }).waitFor()
    await button("id").click()
    await cell("SO-12").waitFor()
    await size.selectOption("1")
    await cell("SO-11").waitFor({ state: "hidden" })
    assert.equal(counts.length, 1, "changing the page, order or page size must reuse the count")
    const scope = page.getByLabel("搜索范围")
    const keyword = page.getByLabel("搜索表格")
    await scope.selectOption("status")
    await keyword.fill("paid")
    await keyword.press("Enter")
    await total(2)
    assert.equal(await jump.inputValue(), "1")
    assert.deepEqual(counts.at(-1).table, { search: { fields: ["status"], value: "paid" } })
    assert.equal(counts.at(-1).offset, undefined)
    assert.equal(counts.at(-1).orderBy, undefined)
    await page.setViewportSize({ width: 390, height: 760 })
    await go(2)
    await cell("SO-11").waitFor()
    assert.ok(await pager.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await keyword.fill("missing")
    await keyword.press("Enter")
    await total(0)
    assert.equal(await button("下一页").count(), 0)
    assert.equal(counts.length, 2, "zero results do not require a separate count")
    await button("清空搜索").click()
    await total(12)
    fail = true
    await setAutoRefresh(page, page, 30)
    await page.clock.fastForward(31_000)
    await button("重新统计").waitFor()
    await setAutoRefresh(page, page, 0)
    await cell("SO-12").waitFor()
    await button("下一页").click()
    await cell("SO-11").waitFor()
    await button("重新统计").waitFor()
    const pageReads = pages.length
    fail = false
    await button("重新统计").click()
    await total(12)
    assert.equal(pages.length, pageReads, "retrying the count must not refresh the page")
    await button("上一页").click()
    await cell("SO-12").waitFor()
    rejectPage = true
    await button("下一页").click()
    await pager.getByText("本页读取失败").waitFor()
    assert.ok(await button("下一页").isDisabled())
    assert.ok(await size.isEnabled())
    await button("上一页").click()
    await cell("SO-12").waitFor()
    await size.selectOption("20")
    await cell("SO-01").waitFor()
    await total(12)
    assert.equal(await jump.count(), 0)
    assert.equal(await button("上一页").count(), 0)
    // Older documents can start between two numbered pages. Pagination must then use the same offsets as a jump.
    const openAt = async (offset) => {
        const response = await page.request.post(origin + "/api/workspaces", {
            headers: { origin, "x-shuriva-request": "1" },
            data: {
                version: 1, title: "起始位置",
                queries: [{ id: "q", datasourceId: source.id, table: "orders", fields: ["reference"],
                    orderBy: { field: "id", direction: "asc" }, offset, limit: 5 }],
                components: [{ id: "orders", type: "table", title: "订单", queryId: "q" }],
            },
        })
        assert.equal(response.status(), 201, await response.text())
        await page.goto(origin + "/community?workspace=" + (await response.json()).id)
        await total(13)
    }
    await openAt(2)
    await cell("SO-03").waitFor()
    await button("下一页").click()
    await cell("SO-10").waitFor()
    assert.equal(await cell("SO-06").count(), 1)
    assert.equal(await cell("SO-11").count(), 0)
    await go(1)
    await cell("SO-01").waitFor()
    await go(2)
    await cell("SO-10").waitFor()
    assert.equal(await cell("SO-06").count(), 1)
    assert.equal(await cell("SO-11").count(), 0)
    await openAt(15)
    await cell("SO-01").waitFor()
    assert.equal(await jump.inputValue(), "1")
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
}
