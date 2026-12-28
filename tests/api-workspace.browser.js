import assert from "node:assert/strict"

export default async function apiWorkspace(page, origin) {
    page.setDefaultTimeout(10000)
    const headers = { origin, "x-shuriva-request": "1" }
    async function send(path, data, method = "POST") {
        const response = await page.request.fetch(origin + "/api/" + path, { method, headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await send("auth/login", { username: "admin", password: "shuriva" })
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL((await info()).provider).origin + "/fixture-api"
    const base = {
        enabled: true, ai: true, automatic: false, kind: "read", method: "GET", inputs: [],
        page: { kind: "none" }, result: ["items"],
        fields: [{ key: "name", type: "string", path: ["name"], nullable: true },
            { key: "quantity", type: "integer", path: ["quantity"] }],
    }
    async function mount(source) {
        const { id } = await send("datasources/api", { source: { auth: { kind: "none" }, ...source }, revision: 0 })
        const { revisions } = await send("datasources/" + id + "/api", undefined, "GET")
        return table => ({ id: table, operation: { id: "data.query", version: 2 }, table, datasourceId: id, fields: ["name", "quantity"], api: { revision: revisions[table] }, limit: 2 })
    }
    const rest = await mount({ name: "本地接口", engine: "rest", endpoint, operations: [
        { ...base, id: "directory", path: "/list", name: "目录", automatic: true, inputs: [
            { key: "category", type: "string", label: "分类", required: true },
            { key: "page", type: "integer" }, { key: "size", type: "integer" },
            { key: "order", type: "string" }, { key: "direction", type: "string" },
        ], page: { kind: "page", position: "page", size: "size", total: ["total"] },
            order: { field: "order", direction: "direction", allowed: ["quantity"] } },
        { ...base, id: "cursor", path: "/cursor", name: "游标列表",
            inputs: [{ key: "after", type: "string" }, { key: "first", type: "integer" }],
            page: { kind: "cursor", position: "after", size: "first", next: ["next"] } },
        { ...base, id: "single", path: "/single", name: "单条", automatic: true },
        { ...base, id: "dispatch", kind: "write", method: "POST", name: "创建工单", path: "/dispatch", fields: [] },
    ] })
    const graph = await mount({ name: "本地图查询", engine: "graphql", endpoint: endpoint + "/graphql",
        schema: "type Item { name: String quantity: Int } type Query { item: Item }",
        operations: [{ ...base, id: "item", name: "单件", method: "POST", path: "", root: "item", result: [] }] })
    const document = { title: "接口工作台", version: 2, queries: [rest("directory"), rest("cursor"), rest("single"), graph("item")],
        components: [
            { id: "directoryRows", type: "table", title: "目录", queryId: "directory" },
            { id: "cursorRows", type: "table", title: "游标列表", queryId: "cursor" },
            { id: "card", type: "metric", title: "接口指标", queryId: "single", field: "quantity" },
            { id: "detail", type: "detail", title: "接口详情", queryId: "single" },
            { id: "chart", type: "chart", chartType: "bar", xField: "name", yField: "quantity", title: "接口图表", queryId: "single" },
            { id: "partial", type: "metric", title: "部分指标", queryId: "item", field: "quantity" },
            { id: "partialList", type: "table", title: "部分列表", queryId: "item" },
        ] }
    const write = rest("dispatch")
    document.apiActions = [{ id: "submit", datasourceId: write.datasourceId, operationId: write.table, revision: write.api.revision }]
    const ws = await send("workspaces", document)
    await send("workspaces/" + ws.id, { revision: ws.revision, document: { ...document, title: "正式工作台" } }, "PUT")
    const reads = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", req => {
        if (req.url().endsWith("/api/workspaces/api/read")) reads.push(req.postDataJSON())
        if (req.url().startsWith(endpoint) || req.url().endsWith("/query")) errors.push("incorrect transport")
    })
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const block = name => by(page, "region", name)
    const click = (parent, name) => by(parent, "button", name).click()
    await page.goto(origin + "/community?workspace=" + ws.id)
    await block("接口指标").getByText("43", { exact: true }).waitFor()
    await block("接口详情").getByText("商品", { exact: true }).waitFor()
    await block("接口图表").getByRole("button", { name: "重新读取" }).waitFor()
    await block("接口图表").locator(".recharts-bar-rectangle path").first().waitFor()
    assert.deepEqual(reads.map(read => read.componentId).sort(), ["card", "chart", "detail"])
    assert.ok(reads.every(read => read.automatic && read.scope.kind === "saved"))
    const directory = block("目录")
    await directory.getByLabel(/分类/).fill("daily")
    await click(directory, "读取数据")
    await by(directory, "cell", "甲").waitFor()
    assert.equal(await by(directory, "button", "name").count(), 0)
    await click(directory, "下一页")
    await by(directory, "cell", "丙").waitFor()
    assert.equal(reads.at(-1).params.page, 2)
    assert.equal(reads.at(-1).params.size, 2)
    await click(directory, "quantity")
    await by(directory, "cell", "乙").waitFor()
    assert.deepEqual(reads.at(-1).params, { inputs: { category: "daily" }, size: 2, sort: { field: "quantity", direction: "asc" } })
    const cursors = block("游标列表")
    await click(cursors, "读取数据")
    await by(cursors, "cell", "第一段").waitFor()
    await click(cursors, "下一页")
    await by(cursors, "cell", "第二段").waitFor()
    assert.ok(reads.at(-1).params.cursor)
    assert.equal(reads.at(-1).params.page, undefined)
    await click(cursors, "上一页")
    await by(cursors, "cell", "第一段").waitFor()
    await click(block("部分指标"), "读取数据")
    await block("部分指标").getByText(/接口结果不完整/).waitFor()
    assert.doesNotMatch(await block("部分指标").textContent(), /706/)
    await click(block("部分列表"), "读取数据")
    await by(block("部分列表"), "cell", "706").waitFor()
    await block("部分列表").getByText(/仅部分字段返回/).waitFor()
    assert.ok(reads.slice(3).every(read => !read.automatic))
    const beforePreview = reads.length
    await click(page, "版本历史")
    const history = by(page, "dialog", "版本历史")
    await click(history, "查看版本 " + ws.revision)
    const historical = by(history, "region", "接口指标")
    await by(historical, "button", "读取数据").waitFor()
    assert.equal(reads.length, beforePreview)
    await click(historical, "读取数据")
    await historical.getByText("43", { exact: true }).waitFor()
    assert.equal(reads.at(-1).scope.kind, "version")
    assert.equal(reads.at(-1).automatic, false)
    assert.doesNotMatch(JSON.stringify(reads) + await page.locator("body").textContent(), /private-cursor|upstream-private/)
    const path = "datasources/" + write.datasourceId + "/api"
    const { source: original } = await send(path, undefined, "GET")
    async function changeSource(revision, patch) {
        const source = { ...original, operations: original.operations.map(op =>
            ["single", "dispatch"].includes(op.id) ? { ...op, ...patch(op) } : op) }
        await send(path, { revision, source }, "PUT")
        await page.reload()
        await block("接口指标").getByText(/重新绑定/).waitFor()
        await click(page, "管理接口操作")
        return by(page, "dialog", "管理接口操作")
    }
    const missing = await changeSource(1, op => ({ fields: op.fields.slice(0, 1), enabled: op.id !== "dispatch" }))
    await missing.getByText(/缺少字段 quantity/).waitFor()
    assert.ok(await by(missing, "button", "确认并重新绑定").isDisabled())
    await click(missing, "取消")
    const restricted = await changeSource(2, op => op.id === "single" ? { ai: false } : {})
    await restricted.getByText(/不在 AI 授权范围内/).waitFor()
    assert.ok(await restricted.getByRole("checkbox", { name: /查询 single/ }).isDisabled())
    assert.ok(await by(restricted, "button", "确认并重新绑定").isDisabled())
    await click(restricted, "取消")
    const manager = await changeSource(3, () => ({}))
    await manager.getByRole("checkbox", { name: /查询 single/ }).check()
    assert.ok(await by(manager, "button", "确认并重新绑定").isDisabled())
    await manager.getByRole("checkbox", { name: /操作 dispatch/ }).check()
    const saving = page.waitForResponse(r => r.url().endsWith("/workspaces/" + ws.id) && r.request().method() === "PUT")
    await click(manager, "确认并重新绑定")
    const response = await saving
    assert.ok(response.ok(), await response.text())
    const next = (await response.json()).document
    assert.deepEqual(next.queries.map(q => q.api.revision === document.queries.find(old => old.id === q.id).api.revision),
        [true, true, false, true])
    assert.notEqual(next.apiActions[0].revision, write.api.revision)
    await block("接口指标").getByText("43", { exact: true }).waitFor()
    assert.deepEqual((await info()).dispatched, [])
    await mount({ name: "保留字段策略", endpoint, engine: "rest", operations: [
        { ...base, id: "probe", name: "字段识别", path: "/single", automatic: true, fields: [
            { key: "label", type: "string", path: ["name"], ai: false, label: "名称" },
        ] },
    ] })
    await checkDiscovery(page, origin)
    assert.equal((await info()).unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}

async function checkDiscovery(page, origin) {
    const edit = page.getByRole("form", { name: "编辑接口" })
    const run = async name => {
        await page.goto(origin + "/community?section=sources")
        const row = page.getByRole("listitem").filter({ hasText: name })
        await row.getByRole("button", { name: "查看接口" }).click()
        await edit.getByText("测试并识别字段", { exact: true }).click()
        await edit.getByRole("button", { name: "确认只读并测试" }).click()
        await edit.getByText(/识别到 2 个字段/).waitFor()
    }
    const apply = edit.getByRole("button", { name: "补充识别到的字段" })
    await run("本地图查询")
    assert.equal(await apply.count(), 0)
    assert.equal(await edit.getByLabel("字段类型 2").inputValue(), "integer")
    await run("保留字段策略")
    await apply.click()
    assert.equal(await edit.getByLabel("字段名 1", { exact: true }).inputValue(), "label")
    assert.equal(await edit.getByLabel("字段显示名 1").inputValue(), "名称")
    assert.equal(await edit.getByLabel("字段名 2", { exact: true }).inputValue(), "quantity")
    assert.equal(await edit.getByRole("checkbox", { name: "脱敏" }).count(), 0)
    assert.equal(await edit.getByRole("checkbox", { name: /AI 可见结构|允许 AI 发现|启用接口|允许自动读取/, checked: true }).count(), 0)
}
