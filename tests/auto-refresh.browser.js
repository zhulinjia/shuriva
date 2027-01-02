import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function autoRefresh(page, origin) {
    page.setDefaultTimeout(10_000)
    await page.clock.install()
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const components = [
        { id: "metric", type: "metric", title: "首项编号", field: "id" },
        { id: "detail", type: "detail", title: "首项详情" },
        { id: "count", type: "count", title: "记录数量" },
        { id: "table", type: "table", title: "记录表" },
        { id: "chart", type: "chart", title: "编号分布", chartType: "bar", xField: "name", yField: "id" },
    ]
    const created = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 3, title: "独立刷新",
            queries: [{
                id: "q",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            }],
            components: components.map((component) => ({ ...component, queryId: "q" })),
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const saved = await created.json()
    const workspace = origin + "/api/workspaces/" + saved.id
    const reads = []
    const unexpected = []
    page.on("pageerror", (error) => unexpected.push(error.message))
    page.on("request", (request) => {
        if (request.url() === workspace + "/query") reads.push(request.postDataJSON().componentId)
        if (request.method() === "PUT" || request.url().includes("/api/assistant/")) unexpected.push(request.url())
    })
    const block = (name) => page.getByRole("region", { name, exact: true })
    const control = (name) => block(name).getByRole("button", { name: "自动刷新", exact: true })
    const manual = name => block(name).getByRole("button", { name: "立即刷新", exact: true })
    const ready = async () => {
        for (const { title } of components) {
            await control(title).waitFor()
            assert.equal(await control(title).getAttribute("aria-description"), "关闭")
        }
        assert.equal(await page.getByRole("button", { name: "重新查询" }).count(), 0)
    }
    const next = (id) => page.waitForResponse((response) => response.url() === workspace + "/query"
        && response.request().postDataJSON().componentId === id && response.ok())
    await page.goto(origin + "/community?workspace=" + saved.id)
    await ready()
    for (const { title, id } of components) {
        reads.length = 0
        await Promise.all([next(id), manual(title).click()])
        assert.deepEqual(reads, [id])
        assert.equal(await control(title).getAttribute("aria-description"), "关闭")
    }
    reads.length = 0
    await page.clock.fastForward(301_000)
    assert.deepEqual(reads, [])
    await setAutoRefresh(page, block("首项编号"), 30)
    await setAutoRefresh(page, block("首项详情"), 60)
    await Promise.all([next("metric"), page.clock.fastForward(31_000)])
    assert.deepEqual(reads, ["metric"])
    await setAutoRefresh(page, block("首项编号"), 0)
    await Promise.all([next("detail"), page.clock.fastForward(31_000)])
    assert.deepEqual(reads, ["metric", "detail"])
    await setAutoRefresh(page, block("首项详情"), 300)
    await page.clock.fastForward(61_000)
    assert.equal(reads.length, 2, "Changing the interval must dispose of the previous timer")
    await Promise.all([next("detail"), page.clock.fastForward(240_000)])
    assert.deepEqual(reads, ["metric", "detail", "detail"])
    await page.getByRole("button", { name: "返回工作台列表" }).click()
    await control("首项详情").waitFor({ state: "hidden" })
    await page.clock.fastForward(301_000)
    assert.equal(reads.length, 3, "Leaving the workspace must stop all timers")
    await page.goto(origin + "/community?workspace=" + saved.id)
    await ready()
    await setAutoRefresh(page, block("首项编号"), 30)
    await page.clock.fastForward(25_000)
    await Promise.all([next("metric"), manual("首项编号").click()])
    await block("首项编号").locator('button[aria-label="立即刷新"][aria-busy="false"]').waitFor()
    assert.equal(await control("首项编号").getAttribute("aria-description"), "每 30 秒")
    const afterManual = reads.length
    await page.clock.fastForward(6_000)
    assert.equal(reads.length, afterManual, "An immediate refresh restarts the timer")
    await Promise.all([next("metric"), page.clock.fastForward(25_000)])
    const beforePause = reads.length
    // Headless Chrome keeps the page visible. Exercise the background guard separately from real offline mode.
    await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, value: true }))
    await page.clock.fastForward(31_000)
    await page.evaluate(() => { delete document.hidden })
    assert.equal(reads.length, beforePause)
    await page.context().setOffline(true)
    try {
        await page.waitForFunction(() => !navigator.onLine)
        await page.clock.fastForward(31_000)
        assert.equal(reads.length, beforePause)
    } finally {
        await page.context().setOffline(false)
    }
    await page.waitForFunction(() => navigator.onLine)
    assert.equal((await (await page.request.get(workspace)).json()).revision, saved.revision)
    assert.deepEqual(unexpected, [])
    const runtime = workspace + "/logs?kind=runtime"
    assert.equal((await (await page.request.get(runtime)).json()).items.length, 0)
    await page.route(workspace + "/query", route => route.fulfill({ status: 503, json: { error: "private-refresh-error" } }), { times: 1 })
    const reported = page.waitForResponse(workspace + "/logs/runtime")
    await page.clock.fastForward(31_000)
    const failure = await reported
    assert.ok(failure.ok())
    assert.deepEqual(failure.request().postDataJSON(), { revision: saved.revision, code: "auto_refresh_failure", componentId: "metric" })
    const events = await (await page.request.get(runtime)).json()
    assert.deepEqual(events.items.map(item => item.code), ["auto_refresh_failure"])
    assert.equal(events.components[events.items[0].componentRef], "首项编号")
    assert.doesNotMatch(JSON.stringify(events.items), /private-refresh-error|records|首项编号/)
}
