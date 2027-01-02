import assert from "node:assert/strict"

// Isolated SQLite with one visible row per initial page. Searching must reach rows on later pages.
export default async function tableSearch(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const columns = [
        { field: "id", label: "编号", hidden: true },
        { field: "name", label: "姓名" },
        { field: "status", label: "状态" },
    ]
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 3, title: "筛选验收",
            queries: [{
                id: "records",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                limit: 1,
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            }],
            components: [{ id: "list", type: "table", title: "记录列表", queryId: "records", columns }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const errors = []
    const writes = []
    const reads = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url().endsWith("/api/assistant/turns") || request.method() === "PUT") writes.push(request.url())
        if (request.url().endsWith("/" + id + "/query") && request.headers()["x-shuriva-page-info"] === "1") reads.push(request.postDataJSON().params)
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const cell = (name) => page.getByRole("cell", { name, exact: true })
    const search = page.getByRole("searchbox", { name: "搜索表格" })
    const scope = page.getByLabel("搜索范围")
    async function checkSearchLayout() {
        const group = page.getByRole("group", { name: "表格搜索" })
        const layout = await group.evaluate((el) => {
            const { top, bottom, left, right } = el.getBoundingClientRect()
            return [...el.querySelectorAll("select, input, button")].map((control) => {
                const rect = control.getBoundingClientRect()
                return {
                    inside: rect.left >= left && rect.right <= right && rect.top >= top && rect.bottom <= bottom,
                    centered: Math.abs(rect.top + rect.bottom - top - bottom) < 3,
                    border: getComputedStyle(control).borderLeftWidth,
                }
            })
        })
        assert.ok(layout.length >= 3 && layout.every((item) => item.inside && item.centered))
        assert.deepEqual(layout.slice(0, 2).map((item) => item.border), ["0px", "0px"])
        assert.equal(await page.getByRole("button", { name: /计算列|汇总/ }).count(), 0)
    }
    const dialog = page.getByRole("dialog", { name: "高级筛选" })
    // Browser clock and the service are deliberately years apart.
    await page.clock.install({ time: new Date("2019-10-03T11:00:00") })
    const firstRead = page.waitForResponse(origin + "/api/workspaces/" + id + "/query")
    await page.goto(origin + "/community?workspace=" + id)
    const calendar = (await firstRead).headers()
    const timeZone = calendar["x-shuriva-time-zone"]
    assert.ok(timeZone && calendar.date)
    const serverDay = new Intl.DateTimeFormat("sv-SE", { timeZone }).format(new Date(calendar.date))
    await cell("Alpha").waitFor()
    await checkSearchLayout()
    await search.fill("x".repeat(4001))
    await search.press("Enter")
    await page.getByRole("alert").filter({ hasText: "4000" }).waitFor()
    await search.fill("Gamma")
    await search.press("Enter")
    await cell("Gamma").waitFor()
    assert.deepEqual(reads.at(-1).table.search, { fields: ["name", "status"], value: "Gamma" })
    assert.ok(await search.evaluate((input) => input === document.activeElement))
    assert.equal(await button("移除 2 列 搜索 Gamma").count(), 0)
    assert.equal(await button("恢复默认查询").count(), 0)
    await search.fill("")
    await cell("Alpha").waitFor()
    assert.equal(reads.at(-1).table?.search, undefined)
    await scope.selectOption("name")
    await search.fill("Beta")
    await button("执行搜索").click()
    await cell("Beta").waitFor()
    assert.deepEqual(reads.at(-1).table.search.fields, ["name"])
    await search.fill("Gamma")
    await button("移除 姓名 搜索 Beta").click()
    await cell("Alpha").waitFor()
    assert.equal(await search.inputValue(), "Gamma")
    await search.press("Enter")
    await cell("Gamma").waitFor()
    await scope.selectOption("status")
    await cell("Gamma").waitFor({ state: "hidden" })
    assert.deepEqual(reads.at(-1).table.search, { fields: ["status"], value: "Gamma" })
    await button("清空搜索").click()
    await cell("Alpha").waitFor()
    assert.equal(await scope.inputValue(), "status")
    assert.equal(await search.inputValue(), "")
    assert.ok(await search.evaluate((input) => input === document.activeElement))
    await scope.selectOption("")
    await button("高级筛选").click()
    await button("应用条件").click()
    await dialog.getByRole("alert").waitFor()
    await dialog.getByLabel("筛选字段").selectOption("status")
    await dialog.getByLabel("筛选方式").selectOption("in")
    await dialog.getByLabel("多个筛选值").fill("done")
    await button("添加条件组").click()
    await dialog.getByLabel("条件组之间").selectOption("or")
    await dialog.getByLabel("筛选字段").last().selectOption("name")
    await dialog.getByLabel("筛选方式").last().selectOption("contains")
    await dialog.getByLabel("筛选值", { exact: true }).fill("Gamma")
    await button("应用条件").click()
    await cell("Beta").waitFor()
    assert.deepEqual(reads.at(-1).table.where, {
        join: "or",
        groups: [
            { join: "and", rules: [{ field: "status", operator: "in", values: ["done"] }] },
            { join: "and", rules: [{ field: "name", operator: "contains", values: ["Gamma"] }] },
        ],
    })
    const filters = reads.at(-1).table.where
    await search.fill("Gamma")
    await search.press("Enter")
    await cell("Gamma").waitFor()
    await button("清空搜索").click()
    await cell("Beta").waitFor()
    assert.deepEqual(reads.at(-1).table.where, filters)
    assert.equal(reads.at(-1).table.search, undefined)
    await button("移除 状态 属于 done").click()
    await cell("Gamma").waitFor()
    await button("移除 姓名 包含 Gamma").click()
    await cell("Alpha").waitFor()
    await button("下一页").click()
    await cell("Beta").waitFor()
    await button("上一页").click()
    await cell("Alpha").waitFor()
    await page.getByLabel("每页条数").selectOption("10")
    await cell("Gamma").waitFor()
    assert.equal(reads.at(-1).table.pageSize, 10)
    const sorted = (predicate) => page.waitForResponse((response) => response.url().endsWith("/" + id + "/query")
        && predicate(response.request().postDataJSON().params))
    const appended = sorted(params => params.table?.sorts?.length === 2)
    await button("姓名").click({ modifiers: ["Shift"] })
    assert.equal((await appended).status(), 200)
    assert.deepEqual(reads.at(-1).table.sorts, [{ field: "id", direction: "asc" }, { field: "name", direction: "asc" }])
    await button("恢复默认排序").click()
    await button("恢复默认排序").waitFor({ state: "hidden" })
    const first = sorted((params) => (params.orderBy ?? params.table?.sorts?.[0])?.field === "status")
    await button("状态").click()
    assert.equal((await first).status(), 200)
    const second = sorted((params) => params.table?.sorts?.length === 2)
    await button("姓名").click({ modifiers: ["Shift"] })
    assert.equal((await second).status(), 200)
    const sorts = [{ field: "status", direction: "asc" }, { field: "name", direction: "asc" }]
    assert.deepEqual(reads.at(-1).table.sorts, sorts)
    await search.fill("Alpha")
    await search.press("Enter")
    await cell("Gamma").waitFor({ state: "hidden" })
    await cell("Alpha").waitFor()
    assert.deepEqual(reads.at(-1).table.sorts, sorts)
    assert.equal(reads.at(-1).table.pageSize, 10)
    await button("恢复默认排序").click()
    await button("恢复默认排序").waitFor({ state: "hidden" })
    await search.fill("")
    await cell("Gamma").waitFor()
    assert.equal(await page.getByLabel("每页条数").inputValue(), "10")
    await page.setViewportSize({ width: 390, height: 740 })
    await search.fill("待搜索")
    await checkSearchLayout()
    await button("清空搜索").click()
    await button("高级筛选").click()
    await dialog.getByLabel("筛选方式").selectOption("between")
    await dialog.getByLabel("快捷日期").selectOption("近 7 天")
    const start = new Date(serverDay + "T00:00:00Z")
    start.setUTCDate(start.getUTCDate() - 6)
    assert.equal(await dialog.getByLabel("区间起始值").inputValue(), start.toISOString().slice(0, 10))
    assert.equal(await dialog.getByLabel("区间结束值").inputValue(), serverDay)
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
    await button("清除筛选").click()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
