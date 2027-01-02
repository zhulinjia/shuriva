import assert from "node:assert/strict"

export default async function apiAssistant(page, origin) {
    page.setDefaultTimeout(10000)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL((await info()).provider).origin + "/fixture-api"
    const fields = [{ key: "name", type: "string", path: ["name"], nullable: true },
        { key: "quantity", type: "integer", path: ["quantity"] }]
    async function mount(name, operation, schema) {
        const source = {
            name, schema, engine: schema ? "graphql" : "rest", endpoint: endpoint + (schema ? "/graphql" : ""),
            auth: { kind: "none" }, operations: [{
                kind: "read", name: "目录", enabled: true, ai: true, automatic: false, page: { kind: "none" }, fields, ...operation,
            }],
        }
        const result = await page.request.post(origin + "/api/datasources/api", { headers, data: { source, revision: 0 } })
        assert.ok(result.ok(), await result.text())
        const { id } = await result.json()
        const settings = await page.request.get(origin + "/api/datasources/" + id + "/api")
        return { id, revision: (await settings.json()).revisions[operation.id] }
    }
    const rest = await mount("接口目录", {
        id: "catalog", method: "GET", path: "/assistant", result: ["items"],
        fields: [...fields, { key: "secretCode", type: "string", path: ["secretCode"], ai: false }],
        inputs: [{ key: "category", label: "类别", type: "string", required: true }],
    })
    const graph = await mount("图查询目录", {
        id: "item", method: "POST", path: "", root: "item", inputs: [], result: [],
    }, "type Item { name: String quantity: Int } type Query { item: Item }")
    const operation = await mount("通知服务", {
        id: "publish", name: "发布通知", kind: "write", method: "POST", path: "", root: "publish",
        fields: [], inputs: [], result: [],
    }, "type Query { count: Int } type Mutation { publish: Boolean! }")
    const reads = []
    const errors = []
    page.on("pageerror", err => errors.push(err.message))
    page.on("request", request => {
        const url = request.url()
        if (url.endsWith("/api/workspaces/api/read")) reads.push(request.postDataJSON())
        if (url.startsWith(endpoint) || url.endsWith("/query") || url.endsWith("/query-details") ||
            url.includes("/api/actions/")) errors.push("unexpected transport")
    })
    const button = name => page.getByRole("button", { name, exact: true }).first()
    async function choose(name) {
        await page.goto(origin + "/community?workspace=new")
        await button("选择数据源").click()
        await page.getByLabel("选择 " + name, { exact: true }).check()
        await button("确认选择").click()
        await page.getByRole("button", { name: "已选择 1 个数据源，" + name + "，更改选择" }).waitFor()
        assert.equal(await button("SQL").count(), 0)
    }
    async function turn(text, create = false) {
        await page.getByRole("textbox", { name: create ? "描述你想完成的业务任务" : "描述工作台需求", exact: true }).fill(text)
        const pending = page.waitForResponse(origin + "/api/assistant/turns")
        await button("发送").click()
        const response = await pending
        assert.ok(response.ok(), await response.text())
        const result = await response.json()
        assert.doesNotMatch(JSON.stringify(result), /fixture-api|secretCode|private-value|row-only/)
        const draft = result.blocks.find(block => block.kind === "draft")
        assert.ok(draft, JSON.stringify(result.blocks.map(block => block.kind)))
        return draft.document
    }
    function binding(document, source) {
        const [query] = document.queries
        assert.equal(query.datasourceId, source.id)
        assert.equal(query.api.revision, source.revision)
        assert.deepEqual(query.fields, ["name", "quantity"])
        assert.match(query.sql, /^SELECT\b/i)
    }
    async function load(kind) {
        await page.getByLabel(/类别（必填）/).fill("private-value")
        await button("读取数据").click()
        await page.getByRole("cell", { name: "row-only" }).waitFor()
        assert.equal(reads.at(-1).scope.kind, kind)
        assert.equal(reads.at(-1).automatic, false)
        assert.equal(await button("SQL").count(), 0)
    }
    await choose("接口目录")
    binding(await turn("从 REST 接口查商品明细", true), rest)
    await button("读取数据").waitFor()
    assert.equal(reads.length, 0)
    await load("draft")
    const workspaces = origin + "/api/workspaces"
    const creating = page.waitForResponse(r => r.url() === workspaces && r.request().method() === "POST")
    binding(await turn("给接口表添加中文列名"), rest)
    await page.getByRole("dialog", { name: "确认工作台变更" }).getByRole("button", { name: "确认并保存" }).click()
    const saved = await (await creating).json()
    binding(saved.document, rest)
    await page.waitForURL(origin + "/community?workspace=" + saved.id)
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await button("版本历史").waitFor()
    assert.equal(await page.getByLabel(/类别（必填）/).inputValue(), "private-value")
    await load("saved")
    await page.getByRole("columnheader", { name: "品名" }).waitFor()
    const saving = page.waitForResponse(r => r.url() === workspaces + "/" + saved.id && r.request().method() === "PUT")
    binding(await turn("把接口表标题改成接口清单"), rest)
    const current = await (await saving).json()
    assert.equal(current.revision, saved.revision + 1)
    assert.equal(current.document.components[0].title, "接口清单")
    binding(current.document, rest)
    await page.getByRole("region", { name: "接口清单", exact: true }).waitFor()
    assert.equal(await page.getByLabel(/类别（必填）/).inputValue(), "private-value")
    await load("saved")
    await page.reload()
    await load("saved")
    await choose("图查询目录")
    binding(await turn("把 GraphQL 单件放到一张表", true), graph)
    await button("读取数据").click()
    await page.getByText(/仅部分字段返回/).waitFor()
    await page.getByRole("cell", { name: "706" }).waitFor()
    assert.equal(reads.at(-1).scope.kind, "draft")
    const previous = reads.length
    await choose("通知服务")
    const onlyAction = await turn("创建只含发布通知按钮的操作页", true)
    assert.deepEqual(onlyAction.queries, [])
    assert.deepEqual(onlyAction.components, [])
    assert.deepEqual(onlyAction.apiActions, [{ id: "publishNotice", operationId: "publish", datasourceId: operation.id, revision: operation.revision }])
    await page.getByRole("region", { name: "发布通知" }).waitFor()
    assert.equal(await button("核对操作").count(), 0)
    const pending = page.waitForResponse(r => r.url() === workspaces && r.request().method() === "POST")
    await button("保存工作台").click()
    const result = await pending
    assert.ok(result.ok(), await result.text())
    await button("核对操作").waitFor()
    assert.equal(reads.length, previous)
    assert.equal((await info()).unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
