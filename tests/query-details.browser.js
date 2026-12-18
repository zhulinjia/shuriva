import assert from "node:assert/strict"

export default async function queryDetails(initial, origin) {
    const context = await initial.context().browser().newContext()
    try {
        await verify(await context.newPage(), origin)
    } finally { await context.close() }
}

async function verify(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    // Capture only writes from the disposable page, never access the user's clipboard.
    await page.addInitScript(() => {
        window.copies = []
        Object.defineProperty(navigator, "clipboard", {
            configurable: true, value: { async writeText(text) { window.copies.push(text) } },
        })
    })
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const workspace = origin + "/api/workspaces"
    const endpoint = workspace + "/query-details"
    const base = { datasourceId: source.id, table: "orders", filters: [{ field: "placed_day", operator: "eq", value: "2026-06-01" }] }
    const fields = ["id", "reference", "status", "placed_day"]
    const orderBy = { field: "id", direction: "asc" }
    const aggregates = [{ fn: "sum", field: "id", as: "total" }]
    const names = { list: "订单列表", count: "订单数量", metric: "编号合计", chart: "按状态统计", first: "首条订单", selected: "选中订单" }
    const created = await page.request.post(workspace, { headers, data: {
        version: 2, title: "查询详情验收",
        queries: [
            { ...base, id: "list", fields, orderBy, limit: 4 },
            { ...base, id: "first", fields, orderBy, limit: 1 },
            { ...base, id: "metric", fields: ["total"], aggregates },
            { ...base, id: "groups", fields: ["status", "total"], groupBy: ["status"], aggregates },
        ],
        components: [
            { id: "list", title: names.list, type: "table", queryId: "list",
                controls: [{ id: "state", field: "status", label: "订单状态", valueType: "text", operator: "eq" }] },
            { id: "count", title: names.count, type: "count", queryId: "list" },
            { id: "metric", title: names.metric, type: "metric", queryId: "metric", field: "total" },
            { id: "chart", title: names.chart, type: "chart", queryId: "groups", chartType: "bar", xField: "status", yField: "total" },
            { id: "first", title: names.first, type: "detail", queryId: "first" },
            { id: "selected", title: names.selected, type: "detail", queryId: "list", rowFrom: { componentId: "list", keyField: "id" } },
        ],
    } })
    assert.equal(created.status(), 201, await created.text())
    const { id, revision } = await created.json()
    const errors = []
    const reads = []
    const inspections = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === endpoint) inspections.push(request)
        if (request.url() === workspace + "/" + id + "/query" || request.url() === workspace + "/preview") {
            const header = request.headers()["x-shuriva-page-info"]
            reads.push({ mode: header === "total" ? "total" : header === "1" ? "page" : "rows", ...request.postDataJSON() })
        }
    })
    const by = (scope, role, name) => scope.getByRole(role, { name, exact: true })
    const button = (scope, name) => by(scope, "button", name)
    const block = key => by(page, key === "selected" ? "dialog" : "region", names[key])
    const table = block("list")
    const dialog = by(page, "dialog", "查询详情")
    const trigger = key => button(block(key), "SQL 查询详情")
    const tab = name => by(dialog, "tab", name)
    const copy = button(dialog, "复制 SQL")
    const sensitive = /SO-0|2026-06-01|\bopen\b|\bpaid\b|\.sqlite\b/i
    let before
    async function inspect(key, mode, action = trigger(key), protectedQuery = false) {
        const current = reads.findLast(read => read.componentId === key && read.mode === mode)
        assert.ok(current, "Missing actual " + key + " " + mode + " query")
        const prior = inspections.length
        if (mode !== "total") {
            before = reads.length
            const label = action.getByText("SQL", { exact: true })
            await label.waitFor({ state: "visible" })
            const bounds = await label.boundingBox()
            assert.ok(bounds && bounds.width >= 30 && bounds.height >= 22, "SQL should be a visible target before hover")
        }
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST"),
            action.click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        assert.deepEqual(response.request().postDataJSON(), { kind: "saved", id, revision, ...current })
        const result = await response.json()
        assert.equal(result.datasourceId, source.id)
        assert.equal(result.table, "orders")
        assert.equal(result.engine, "sqlite")
        assert.equal(result.mode, mode === "total" ? "tableTotal" : key === "count" ? "count" : "rows")
        assert.doesNotMatch(JSON.stringify(result), sensitive)
        await dialog.getByText(names[key], { exact: true }).waitFor()
        if (protectedQuery) {
            assert.equal(result.sql, null)
            assert.deepEqual(result.parameters, [])
            assert.deepEqual(result.features, [])
            await dialog.getByText(/已隐藏 SQL 和参数/).waitFor()
            assert.doesNotMatch(await dialog.innerText(), /\bSELECT\b|\bvisible\b/i)
            assert.equal(await copy.count(), 0)
        } else {
            assert.match(result.sql, /SELECT[\s\S]*\?/i)
            assert.ok(result.parameters.length > 0)
            for (const param of result.parameters) assert.deepEqual(Object.keys(param), ["type"])
            await dialog.getByText(result.sql, { exact: true }).waitFor()
        }
        const evidence = by(dialog, "region", "结果核对")
        if (protectedQuery || mode === "total") assert.equal(await evidence.count(), 0)
        else {
            await evidence.waitFor()
            if (key === "metric") assert.match(await evidence.innerText(), /按 id 求和/)

        }
        assert.doesNotMatch(await dialog.innerText(), sensitive)
        assert.equal(inspections.length, prior + 1)
        assert.equal(reads.length, before, "Inspection must not run another business query")
        return result
    }
    async function copySql(sql) {
        const length = await page.evaluate(() => window.copies.length)
        await copy.click()
        await page.waitForFunction(count => window.copies.length > count, length)
        const copied = await page.evaluate(() => window.copies.at(-1))
        assert.equal(copied, sql)
        assert.doesNotMatch(copied, sensitive)
    }
    async function close() {
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
        assert.equal(reads.length, before)
    }

    await page.goto(origin + "/community?workspace=" + id)
    const total = n => table.getByText("共 " + n + " 条", { exact: true }).waitFor()
    const cell = text => by(table, "cell", text).waitFor()
    await total(12)
    const keys = ["count", "metric", "chart", "first", "list"]
    for (const key of keys) await trigger(key).waitFor()
    for (const width of [1440, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        assert.equal(await button(page, "更多操作").count(), 0)
        for (const key of keys) {
            const refresh = button(block(key), "立即刷新")
            await refresh.waitFor()
            const [sql, timer, box] = await Promise.all([trigger(key).boundingBox(), refresh.boundingBox(), block(key).boundingBox()])
            assert.ok(sql && timer && box)
            assert.ok(sql.x >= box.x && timer.x + timer.width <= box.x + box.width + 1)
            assert.ok(Math.abs(sql.y - timer.y) < 2 && Math.abs(sql.x + sql.width - timer.x) < 3, key + " SQL belongs beside refresh")
        }
        if (width === 390) {
            const search = await table.getByLabel("搜索表格").boundingBox()
            const sql = await trigger("list").boundingBox()
            assert.ok(search && sql && search.y >= sql.y + sql.height, "The narrow table needs a separate search row")
        }
    }
    assert.equal(inspections.length, 0)
    await table.getByLabel("订单状态", { exact: true }).fill("open")
    await button(table, "应用筛选").click()
    await total(9)
    await table.getByLabel("搜索范围").selectOption("reference")
    const search = table.getByLabel("搜索表格")
    await search.fill("SO-0")
    const [searched] = await Promise.all([
        page.waitForResponse(r => r.url() === workspace + "/" + id + "/query" &&
            r.request().headers()["x-shuriva-page-info"] === "total" && r.request().postDataJSON().params.table?.search?.value === "SO-0"),
        search.press("Enter"),
    ])
    assert.equal(searched.status(), 200)
    await button(table, "下一页").click()
    await cell("SO-05")
    const data = await inspect("list", "page")
    assert.match(await by(dialog, "region", "结果核对").innerText(), /还有数据未展示/)
    assert.deepEqual(data.page, { limit: 4, offset: 4, extraRow: true })
    assert.match(data.sql, /ORDER BY .*LIMIT 5 OFFSET 4/i)
    assert.deepEqual(inspections.at(-1).postDataJSON().params.controls, { state: "open" })
    assert.deepEqual(inspections.at(-1).postDataJSON().params.table.search, { fields: ["reference"], value: "SO-0" })
    await copySql(data.sql)
    const count = await inspect("list", "total", tab("总条数"))
    assert.match(count.sql, /COUNT\(/i)
    assert.doesNotMatch(count.sql, /ORDER BY|OFFSET|LIMIT/i)
    await copySql(count.sql)
    await tab("数据查询").click()
    await dialog.getByText(data.sql, { exact: true }).waitFor()
    await close()

    await button(table, "查看详情：5").click()
    await block("selected").getByText("SO-05", { exact: true }).waitFor()
    const selected = await inspect("selected", "rows")
    assert.ok(selected.features.includes("selection"))
    assert.equal(inspections.at(-1).postDataJSON().params.rowKey, 5)
    await close()
    await button(block("selected"), "关闭详情").click()
    await button(table, "下一页").click()
    await cell("SO-09")
    const last = await inspect("list", "page")
    assert.equal(last.page.offset, 8)
    const inspected = inspections.length
    await tab("总条数").click()
    await dialog.getByText(/最后一页.*偏移量.*行数/).waitFor()
    assert.equal(await copy.count(), 0)
    assert.equal(inspections.length, inspected)
    await close()

    for (const [key, pattern] of [["count", /COUNT\(/i], ["metric", /SUM\(/i], ["first", /LIMIT 1\b/i], ["chart", /GROUP BY/i]]) {
        if (key === "chart") await page.setViewportSize({ width: 360, height: 640 })
        const result = await inspect(key, key === "chart" ? "page" : "rows")
        assert.match(result.sql, pattern)
        assert.equal(await tab("总条数").count(), 0)
        if (key === "chart") {
            await copySql(result.sql)
            const fits = await dialog.evaluate(node => {
                const rect = node.getBoundingClientRect()
                return rect.left >= -1 && rect.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1 &&
                    document.documentElement.scrollWidth <= innerWidth + 1
            })
            assert.ok(fits, "Query details overflowed the narrow viewport")
        }
        await close()
    }
    // Change access on another tab of the same disposable instance, without reloading the workspace.
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.reload()
    await total(12)
    const other = await page.context().newPage()
    await other.goto(origin + "/test-info")
    await page.bringToFront()
    const resource = origin + "/api/datasources/" + source.id
    const originalAccess = (await (await other.request.get(resource + "/schema")).json()).preferences.access
    const restriction = { tables: [{ name: "orders", row: { field: "visible", value: 1 } }] }
    async function changeAccess(access, broadcast = true) {
        const { preferences } = await (await other.request.get(resource + "/schema")).json()
        const saved = await other.request.put(resource + "/metadata", { headers, data: { ...preferences, access } })
        assert.equal(saved.status(), 200, await saved.text())
        assert.ok((await saved.json()).revision > preferences.revision)
        if (!broadcast) return
        await other.evaluate(id => {
            const channel = new BroadcastChannel("shuriva.source.preferences")
            channel.postMessage({ kind: "preferences", id })
            channel.close()
        }, source.id)
    }
    async function closedWithoutSql() {
        await dialog.waitFor({ state: "hidden" })
        assert.equal(await page.locator("[role=dialog] pre, [role=dialog] code").count(), 0)
        assert.equal(await button(page, "复制 SQL").count(), 0)
    }

    await inspect("list", "page")
    await copy.waitFor()
    const openRequests = inspections.length
    // Pause the next table read. The old text and copy control must already be gone during refresh.
    const resume = Promise.withResolvers()
    const readUrl = workspace + "/" + id + "/query"
    const hold = async route => {
        if (route.request().postDataJSON().componentId === "list") await resume.promise
        if (!route.request().failure()) await route.continue()
    }
    await page.route(readUrl, hold)
    try {
        await changeAccess(restriction)
        await closedWithoutSql()
    } finally {
        resume.resolve()
        await page.unrouteAll({ behavior: "wait" })
    }
    await total(11)
    assert.equal(inspections.length, openRequests)
    await inspect("list", "page", trigger("list"), true)
    await close()
    // Omission preserves prior restrictions. Explicitly restore the fixture's initial table policy.
    await changeAccess(originalAccess ?? { tables: [] })
    await total(12)

    // Hold only the parsed result of one real request, so aborting fetch cannot mask a stale UI update.
    await page.evaluate(endpoint => {
        const json = Response.prototype.json
        Response.prototype.json = async function () {
            if (this.url !== endpoint) return json.call(this)
            Response.prototype.json = json
            const result = await json.call(this)
            window.priorSql = result.sql
            await new Promise(resolve => { window.deliverDetails = resolve })
            return result
        }
    }, endpoint)
    await trigger("list").click()
    await page.waitForFunction(() => typeof window.deliverDetails === "function")
    assert.match(await page.evaluate(() => window.priorSql), /SELECT/i)
    await changeAccess(restriction)
    await closedWithoutSql()
    await total(11)
    await inspect("list", "page", trigger("list"), true)
    await page.evaluate(async () => {
        window.deliverDetails()
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    assert.ok(await dialog.getByText(/已隐藏 SQL 和参数/).isVisible())
    assert.equal(await dialog.locator("pre,code").count(), 0)
    assert.equal(await copy.count(), 0)
    await close()

    // Neither tab may still offer the earlier SQL, including on a fresh page.
    await page.reload()
    await total(11)
    await inspect("list", "page", trigger("list"), true)
    await inspect("list", "total", tab("总条数"), true)
    await close()

    // A different device sends no local broadcast. The rejected inspection must clear existing results.
    await changeAccess({ tables: [{ name: "orders", read: false }] }, false)
    await cell("SO-01")
    const attempts = inspections.length
    const [denied, refreshed] = await Promise.all([
        page.waitForResponse(r => r.url() === endpoint),
        page.waitForResponse(r => r.url() === readUrl && r.request().postDataJSON().componentId === "list"),
        trigger("list").click(),
    ])
    assert.equal(denied.status(), 403, await denied.text())
    assert.equal(refreshed.status(), 403, await refreshed.text())
    await closedWithoutSql()
    await table.getByRole("alert").waitFor()
    await block("first").getByRole("alert").waitFor()
    await block("first").getByText(/核对所用表和字段的读取权限/).waitFor()
    assert.doesNotMatch(await table.innerText(), /SO-0|\bopen\b|\bpaid\b/i)
    assert.equal(await page.getByText("SO-01", { exact: true }).count(), 0)
    assert.equal(inspections.length, attempts + 1)
    await other.close()
    assert.equal((await (await page.request.get(origin + "/test-info")).json()).generationRequests, 0)
    assert.deepEqual(errors, [])
}
