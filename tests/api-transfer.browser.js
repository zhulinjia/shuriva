import assert from "node:assert/strict"

// Isolated SQLite + local HTTP fixtures. All writes terminate at the test collector.
export default async function apiTransfer(page, origin) {
    page.setDefaultTimeout(15000)
    const headers = { origin, "x-shuriva-request": "1" }
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL((await info()).provider).origin + "/fixture-api"
    async function api(path, data) {
        const response = await page.request.fetch(origin + "/api/" + path, { headers, method: data ? "POST" : "GET", data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await api("auth/login", { username: "admin", password: "shuriva" })
    const [database] = await api("datasources")
    const file = await api("file-import", { name: "文件目录",
        files: [{ name: "catalog.csv", content: Buffer.from("name\nCSVOnly").toString("base64") }],
        tables: [{ fileIndex: 0, sheet: "catalog", table: "catalog", mode: "add" }] })
    async function source(name, op) {
        const { id } = await api("datasources/api", { revision: 0, source: {
            name, endpoint, engine: "rest", auth: { kind: "none" }, operations: [{
                enabled: true, ai: true, automatic: false, page: { kind: "none" }, ...op,
            }],
        } })
        const { revisions } = await api("datasources/" + id + "/api")
        return { id, revision: revisions[op.id] }
    }
    const lookup = await source("远端目录", {
        id: "lookup", name: "目录接口", kind: "read", path: "/assistant", method: "GET",
        inputs: [{ key: "category", label: "类别", type: "string", required: true }],
        identity: "quantity", result: ["items"],
        fields: [{ key: "name", type: "string", path: ["name"] }, { key: "quantity", type: "integer", path: ["quantity"] },
            { key: "empty", type: "string", path: ["empty"], nullable: true }],
    })
    const destination = await source("目标服务", {
        id: "transfer", name: "提交记录", kind: "write", path: "/transfer", method: "POST", fields: [], result: [],
        inputs: [{ key: "title", label: "标题", type: "string", required: true }, { key: "note", label: "备注", type: "string" }],
    })
    const workspace = await api("workspaces", {
        version: 3, title: "跨来源授权", queries: [
            {
                id: "records",
                datasourceId: database.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            },
            { id: "item", datasourceId: lookup.id, operation: { id: "data.query", version: 2 }, table: "lookup",
                fields: ["quantity", "name", "empty"], sql: "SELECT quantity, name, empty FROM lookup", api: { revision: lookup.revision } },
            { id: "file", datasourceId: file.id, table: "catalog", fields: ["name"], operation: { id: "data.query", version: 2 }, sql: "SELECT name FROM catalog" },
        ],
        components: [
            { type: "table", id: "list", title: "原本列表", queryId: "records", columns: [{ field: "status", hidden: true }] },
            { type: "detail", id: "detail", title: "远端详情", queryId: "item" },
            { type: "table", id: "csv", title: "文件记录", queryId: "file" },
        ],
        apiActions: [{ id: "transfer", operationId: "transfer", datasourceId: destination.id, revision: destination.revision }],
    })
    const errors = []
    const reads = []
    const events = []
    const checks = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", req => {
        if (req.url().includes("/api/workspaces/api/actions/")) {
            const body = req.postDataJSON()
            if (body.checkOnly) checks.push(body)
            else events.push({ method: req.url().split("/").pop(), body })
        }
        if (req.url().endsWith("/api/workspaces/api/read")) reads.push(req.postDataJSON())
        if (req.url().startsWith(endpoint)) errors.push("direct API request")
    })
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const button = (parent, name) => by(parent, "button", name)
    const form = by(page, "region", "提交记录")
    const chooser = by(page, "dialog", "从工作台记录填入")
    const verification = by(page, "dialog", "确认执行接口操作")
    const actual = async () => (await info()).dispatched
    await page.goto(origin + "/community?workspace=" + workspace.id)
    const original = by(page, "region", "原本列表")
    await by(original, "cell", "Alpha").waitFor()
    await by(by(page, "region", "文件记录"), "cell", "CSVOnly").waitFor()
    const order = await original.getByRole("row").allTextContents()
    for (const [index, componentId, value] of [[0, "list", "Alpha"], [1, "detail", "row-only"]]) {
        await button(form, "从工作台记录填入").click()
        await chooser.getByRole("combobox", { name: "来源组件" }).selectOption(componentId)
        assert.equal(await chooser.getByRole("option", { name: /文件记录/ }).count(), 0)
        if (index) {
            await chooser.getByLabel(/类别/).fill("private-value")
            assert.equal(checks.at(-1).componentId, componentId)
            assert.equal(checks.at(-1).params, undefined)
        }
        assert.equal(events.length, index * 3)
        const pending = page.waitForResponse(origin + "/api/workspaces/api/actions/records")
        await button(chooser, "读取候选记录").click()
        const result = await pending
        assert.ok(result.ok(), await result.text())
        const candidates = await result.json()
        assert.equal(candidates.fields.includes("status"), false)
        const request = events.at(-1)
        assert.equal(request.method, "records")
        assert.equal(request.body.componentId, componentId)
        if (index) assert.equal(request.body.params.inputs.category, "private-value")
        else assert.equal(request.body.params, undefined)
        await by(chooser, "cell", value).waitFor()
        await chooser.getByRole("radio", { name: "选择第 1 条" }).check()
        if (index) {
            assert.equal(candidates.rows[0].values.empty, null)
            const note = chooser.getByRole("combobox", { name: "为 备注 选择来源字段" })
            assert.equal(await note.locator('option[value="empty"]').count(), 0)
            assert.equal(await note.locator('option[value="name"]').count(), 1)
        }
        const field = chooser.getByRole("combobox", { name: "为 标题 选择来源字段" })
        assert.equal(await field.locator("option").count(), 2)
        await field.selectOption("name")
        await button(chooser, "使用所选字段").click()
        assert.equal(await form.getByLabel(/标题（必填）/).count(), 0)
        assert.ok(await button(form, "核对操作").isDisabled())
        await form.getByRole("checkbox", { name: /同意本次将所选字段传给/ }).check()
        await button(form, "核对操作").click()
        await verification.getByText("name → title").waitFor()
        assert.match(await verification.textContent(), new RegExp(value))
        assert.deepEqual(await actual(), index ? ["db"] : [])
        const preflight = events.at(-1)
        assert.equal(preflight.method, "prepare")
        assert.deepEqual(preflight.body.inputs, {})
        assert.equal(preflight.body.transfer.allowed, true)
        assert.deepEqual(preflight.body.transfer.mappings, [{ field: "name", input: "title" }])
        assert.equal(preflight.body.transfer.rowRef, candidates.rows[0].rowRef)
        await button(verification, "授权并执行一次").click()
        await form.getByText("执行成功。").waitFor()
        const confirmation = events.at(-1)
        assert.equal(confirmation.method, "confirm")
        assert.deepEqual(confirmation.body.transfer, preflight.body.transfer)
        assert.deepEqual(await actual(), index ? ["db", "api"] : ["db"])
        assert.equal(await form.getByRole("checkbox").count(), 0)
        assert.deepEqual(await original.getByRole("row").allTextContents(), order)
    }
    await page.reload()
    await by(original, "cell", "Alpha").waitFor()
    assert.equal(await form.getByLabel(/标题（必填）/).inputValue(), "")
    assert.equal(reads.length, 0)
    assert.equal(events.length, 6)
    assert.deepEqual(await actual(), ["db", "api"])
    assert.equal((await info()).unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
