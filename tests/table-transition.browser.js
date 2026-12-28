import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"
import { openTable } from "./fixtures/table-page.js"

async function revokedSource(page, origin, source) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.equal(response.status(), 201, await response.text())
        return response.json()
    }
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const payments = await post("/api/datasources", { name: "独立支付库", engine: "sqlite", config: { path: paymentPath } })
    const saved = await post("/api/workspaces", {
        version: 2, title: "读取授权变化",
        queries: [
            {
                id: "records",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name FROM records",
                identity: "id",
            },
            {
                id: "orders",
                datasourceId: source.id,
                table: "orders",
                fields: ["id", "reference"],
                limit: 4,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, reference FROM orders ORDER BY id ASC",
            },
            {
                id: "payments",
                datasourceId: payments.id,
                table: "payments",
                fields: ["payment_id", "user_id"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT payment_id, user_id FROM payments",
            },
        ],
        components: [
            { id: "local", type: "table", title: "局部配置", queryId: "records" },
            { id: "trigger", type: "table", title: "开始刷新", queryId: "records" },
            { id: "cached", type: "table", title: "已读取", queryId: "records" },
            { id: "paging", type: "table", title: "正在翻页", queryId: "orders" },
            { id: "independent", type: "table", title: "独立查询", queryId: "payments" },
        ],
    })
    const endpoint = origin + "/api/workspaces/" + saved.id + "/query"
    const region = name => page.getByRole("region", { name, exact: true })
    const refresh = block => block.getByRole("button", { name: "立即刷新" }).click()
    const local = region("局部配置")
    const trigger = region("开始刷新")
    const cached = region("已读取")
    const paging = region("正在翻页")
    const independent = region("独立查询")
    await page.goto(origin + "/community?workspace=" + saved.id)
    for (const block of [local, trigger, cached]) await block.getByText("Alpha", { exact: true }).waitFor()
    await paging.getByText("共 13 条", { exact: true }).waitFor()
    await independent.getByText("member-only-102", { exact: true }).waitFor()
    const requests = []
    const resume = Promise.withResolvers()
    // A draft can lose a field before authorization, resulting in a 400 rather than a 403.
    const missing = async route => {
        const { componentId } = route.request().postDataJSON()
        if (componentId === "independent") requests.push(componentId)
        if (componentId !== "trigger") return route.continue()
        await route.fulfill({ status: 400, json: { code: "workspace_field_unavailable", error: "字段不可用" } })
    }
    await page.route(endpoint, missing)
    const rechecked = page.waitForResponse(r => r.url() === endpoint && r.request().postDataJSON().componentId === "cached")
    await refresh(trigger)
    await trigger.getByRole("alert").getByText(/表或字段不可用/).waitFor()
    assert.ok((await rechecked).ok())
    await cached.getByText("Alpha", { exact: true }).waitFor()
    await page.unroute(endpoint, missing)
    await page.reload()
    for (const block of [local, trigger, cached]) await block.getByText("Alpha", { exact: true }).waitFor()
    await independent.getByText("member-only-102", { exact: true }).waitFor()
    await paging.getByText("共 13 条", { exact: true }).waitFor()
    await page.route(endpoint, async route => {
        const { componentId } = route.request().postDataJSON()
        requests.push(componentId)
        if (componentId === "local") {
            return route.fulfill({ status: 403, json: { code: "workspace_action_unavailable", error: "当前能力已停用。" } })
        }
        if (componentId === "paging" || componentId === "cached") await resume.promise
        if (!route.request().failure()) return route.continue()
    })
    await refresh(local)
    await local.getByText("当前能力已停用。").waitFor()
    assert.deepEqual(requests, ["local"])

    // No BroadcastChannel notification. Only the first failed read signals the change.
    const resource = origin + "/api/datasources/" + source.id
    const { preferences } = await (await page.request.get(resource + "/schema")).json()
    const changed = await page.request.put(resource + "/metadata", {
        headers, data: { ...preferences, access: { version: 3, tables: [] } },
    })
    assert.equal(changed.status(), 200, await changed.text())
    const denied = block => block.getByRole("alert").getByText(/没有权限/).waitFor()
    try {
        await paging.getByRole("button", { name: "下一页" }).click()
        await paging.locator("tbody[inert]").getByText("SO-01").waitFor()
        await refresh(trigger)
        await denied(trigger)
        for (const block of [cached, paging]) {
            await block.getByText("正在读取数据…").waitFor()
            assert.doesNotMatch(await block.innerText(), /Alpha|SO-0|共 13 条/)
        }
        assert.ok(await independent.getByText("member-only-102", { exact: true }).isVisible())
    } finally {
        resume.resolve()
    }
    await Promise.all([denied(cached), denied(paging)])
    assert.equal(requests.filter(id => id === "trigger").length, 1)
    assert.equal(requests.filter(id => id === "local").length, 1)
    assert.ok(!requests.includes("independent"))
    assert.ok(await independent.getByText("member-only-102", { exact: true }).isVisible())
}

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
            queries: [{
                id: "q",
                datasourceId: source.id,
                table: "orders",
                fields: ["id", "reference", "status"],
                limit: 4,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, reference, status FROM orders ORDER BY id ASC",
            }],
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
    let deniedCounts = 0
    await page.route(endpoint, async (route) => {
        if (route.request().headers()["x-shuriva-page-info"] === "total") {
            if (denyCount) {
                deniedCounts++
                return route.fulfill({ status: 403, json: { error: "denied" } })
            }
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
    // The SQL order is part of the dataset. Header sorting starts with its own ascending selection.
    await transition(() => button("id").click(), "SO-01")
    assert.equal((await measure()).order, "ascending")
    await transition(() => button("id").click(), "SO-13")
    assert.equal((await measure()).order, "descending")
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
    await tick()
    await table.getByRole("alert").getByText(/没有权限/).waitFor()
    assert.equal(deniedCounts, 1)
    await revokedSource(page, origin, source)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
}
