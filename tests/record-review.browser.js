import assert from "node:assert/strict"

// Simulate only the assistant reply. Workspace persistence, conflict handling and reads use the real fixture service.
export default async function recordReview(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const created = await page.request.post(origin + "/api/workspaces", { headers, data: {
        version: 3, title: "客户名单",
        queries: [{ id: "q", datasourceId: source.id, table: "records", identity: "id", fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 }, sql: "SELECT id, name, status FROM records ORDER BY id" }],
        components: [{ id: "list", queryId: "q", title: "名单", type: "table" }],
    } })
    assert.equal(created.status(), 201, await created.text())
    const saved = await created.json()
    const endpoint = origin + "/api/workspaces/" + saved.id
    const read = async () => (await page.request.get(endpoint)).json()
    const button = name => page.getByRole("button", { name, exact: true })
    const input = page.getByLabel("描述工作台需求", { exact: true })
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    const errors = []
    const writes = []
    const attempts = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === endpoint && request.method() === "PUT") writes.push(request.postDataJSON())
        if (request.url().startsWith(origin + "/api/database/")) attempts.push(request.url())
    })
    const form = { operations: ["update"], updateEntry: "row", keyField: "id", fields: [{ field: "name", label: "姓名" }] }
    const view = { kind: "cards", titleField: "name", statusField: "status", sections: [{ title: "编号", columns: 1, fields: ["id"] }] }
    let changeView = false
    await page.route(origin + "/api/assistant/turns", route => {
        const { requestId, editor } = route.request().postDataJSON()
        const { document } = editor
        const table = document.components[0]
        if (changeView) table.recordView = view
        else table.form = table.form ? { ...form, operations: ["insert", "update"], updateEntry: "both" } : form
        return route.fulfill({ json: { requestId, traceId: crypto.randomUUID(), blocks: [{ kind: "draft", mode: "edit", document }] } })
    })
    async function ask(text) {
        await input.fill(text)
        await input.press("Enter")
        await review.waitFor()
        const summary = await review.innerText()
        if (changeView) assert.match(summary, /改为卡片.*标题 name.*状态 status.*编号.*id/)
        else {
            assert.match(summary, /主键 id/)
            assert.match(summary, /姓名 \(name\)/)
        }
        assert.doesNotMatch(summary, /SELECT|Alpha|Beta/)
        return summary
    }
    async function confirm(status) {
        const result = page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PUT")
        await button("确认并保存").click()
        assert.equal((await result).status(), status)
    }
    await page.goto(origin + "/community?workspace=" + saved.id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    if (!await input.isVisible()) await button("展开 AI").click()
    assert.match(await ask("给每行加编辑按钮"), /仅单条/)
    await button("保留当前草稿").click()
    assert.deepEqual(writes, [])
    assert.deepEqual((await read()).document, saved.document)
    await ask("给每行加编辑按钮")
    await confirm(200)
    await button("编辑此条记录").first().waitFor()
    const withForm = await read()
    assert.deepEqual(withForm.document.components[0].form, form)
    changeView = true
    await ask("改成客户卡片，保留编辑入口")
    await button("保留当前草稿").click()
    assert.deepEqual(await read(), withForm)
    await ask("改成客户卡片，保留编辑入口")
    await confirm(200)
    await page.locator("[data-record-view=cards] article").first().getByText("Alpha", { exact: true }).waitFor()
    assert.ok(await button("编辑此条记录").first().isEnabled())
    const edited = await read()
    assert.deepEqual(edited.document.queries, withForm.document.queries)
    assert.deepEqual(edited.document.components[0], { ...withForm.document.components[0], recordView: view })
    changeView = false
    const changes = await ask("也允许批量编辑和新增")
    assert.match(changes, /可批量/)
    assert.match(changes, /共用字段/)
    const external = await page.request.put(endpoint, { headers, data: {
        revision: edited.revision, document: { ...edited.document, title: "另一设备保存的名单" },
    } })
    assert.equal(external.status(), 200, await external.text())
    await confirm(409)
    await button("读取当前版本").waitFor()
    assert.deepEqual(await read(), await external.json())
    assert.equal(writes.length, 3)
    assert.deepEqual(attempts, [])
    assert.deepEqual(errors, [])
}
