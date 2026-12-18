import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"
import { openTable } from "./fixtures/table-page.js"

export default async function tableTransition(page, origin) {
    await page.clock.install()
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1440, height: 820 })
    const { button, cell, errors, writes } = await openTable(page, origin)
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" },
        data: {
            version: 2, title: "更新表格",
            queries: [{ id: "q", datasourceId: source.id, table: "orders", fields: ["id", "reference", "status"],
                limit: 4, orderBy: { field: "id", direction: "asc" } }],
            components: [{ id: "list", type: "table", title: "订单列表", queryId: "q" }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const endpoint = origin + "/api/workspaces/" + id + "/query"
    const table = page.getByRole("region", { name: "订单列表" })
    const ready = table.locator('table[aria-busy="false"] tbody:not([inert])')
    const updating = table.locator('table[aria-busy="true"] tbody[inert]')
    const search = table.getByLabel("搜索表格")
    const total = (n) => table.getByText("共 " + n + " 条", { exact: true }).waitFor()
    const filter = async (text) => {
        await search.fill(text)
        await search.press("Enter")
    }
    let gate
    const slowCount = Promise.withResolvers()
    const startedCount = Promise.withResolvers()
    let delayCount = false
    let denyCount = false
    await page.route(endpoint, async (route) => {
        if (route.request().headers()["x-shuriva-page-info"] === "total") {
            if (denyCount) return route.fulfill({ status: 403, json: { error: "denied" } })
            if (delayCount) {
                startedCount.resolve()
                await slowCount.promise
            }
        } else if (gate) {
            const hold = gate
            hold.started.resolve()
            await hold.release.promise
            if (hold.failure) return route.fulfill(hold.failure)
        }
        return route.continue()
    })
    function hold(failure) {
        gate = { started: Promise.withResolvers(), release: Promise.withResolvers(), failure }
        return gate
    }
    hold()
    try {
        await page.goto(origin + "/community?workspace=" + id)
        await table.getByText("正在读取数据…").waitFor()
        assert.ok(await table.locator('[data-slot="skeleton"]').count())
    } finally {
        gate.release.resolve()
    }
    await total(13)
    const original = await table.locator("table").elementHandle()
    const measure = () => table.evaluate((node) => ({
        rows: [...node.querySelectorAll("tbody tr")].map((row) => row.innerText),
        height: node.querySelector("table").offsetHeight,
        pager: node.querySelector("nav").offsetTop - node.querySelector("table").offsetTop,
        current: node.querySelector('[aria-current="page"]')?.textContent,
        order: node.querySelector("th[aria-sort]")?.getAttribute("aria-sort"),
        total: node.querySelector("nav span span")?.textContent,
    }))
    async function transition(action, first, failure) {
        const before = await measure()
        hold(failure)
        try {
            await action()
            await updating.waitFor()
            await gate.started.promise
            assert.deepEqual(await measure(), before)
            assert.ok(await original.evaluate((el) => el.isConnected))
            assert.ok(await button("下一页").isDisabled())
            assert.equal(await button("重新查询").count(), 0)
            assert.equal(await table.locator("[data-copy-column]").count(), 0)
        } finally {
            gate.release.resolve()
        }
        if (failure) return
        await ready.waitFor()
        await cell(first).waitFor()
        assert.ok(await original.evaluate((el) => el.isConnected))
    }

    await transition(() => button("下一页").click(), "SO-05")
    await transition(() => button("上一页").click(), "SO-01")
    await transition(() => button("id").click(), "SO-13")
    await table.getByLabel("搜索范围").selectOption("status")
    await transition(() => filter("open"), "SO-10")
    await total(10)
    await transition(() => button("下一页").click(), "SO-06")
    await transition(async () => {
        await button("立即刷新").click()
        // Observe the committed busy state while the query is still held by the route.
        await updating.waitFor()
        assert.ok(await button("立即刷新").isDisabled())
    }, "SO-06")
    await total(10)
    assert.equal(await search.inputValue(), "open")
    await transition(() => button("上一页").click(), "SO-10")
    await setAutoRefresh(page, table, 30)
    const tick = () => page.clock.fastForward(31_000)
    await transition(tick, "SO-10")
    await total(10)

    // A retry of the same key may have both cached data and a previous error.
    const timeout = { status: 503, json: { code: "query_interrupted", error: "timeout" } }
    await transition(tick, null, timeout)
    await table.getByRole("alert").getByText(/仍显示上次结果/).waitFor()
    await transition(() => button("重试").click(), "SO-10")
    await total(10)

    // Cancelling a superseded request must not reset the currently visible page.
    const earlier = hold()
    try {
        await filter("paid")
        await updating.waitFor()
        await earlier.started.promise
        await transition(() => filter("ope"), "SO-10")
    } finally {
        earlier.release.resolve()
    }
    await total(10)
    await transition(() => button("下一页").click(), null, timeout)
    await table.getByRole("alert").getByText(/仍显示上次结果/).waitFor()
    await table.locator("tbody[inert]").getByText("SO-10").waitFor()
    // A new refresh must not join an older count which is still in flight.
    delayCount = true
    try {
        await transition(() => button("重试").click(), "SO-06")
        await startedCount.promise
        await total(10)
        denyCount = true
        await tick()
        await table.getByRole("alert").getByText(/没有权限/).waitFor()
    } finally {
        slowCount.resolve()
    }
    assert.equal(await table.locator("tbody").count(), 0)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
}
