import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { openSqlEditor } from "./fixtures/sql-editor.js"

export default async function databaseEngine(page, origin) {
    page.setDefaultTimeout(10_000)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { path } = await info()
    // Keep an independent copy in the fixture's disposable directory. Both schemas and source names match.
    const twinPath = path + ".twin.sqlite"
    const initial = new Database(path, { readonly: true, fileMustExist: true })
    try { await initial.backup(twinPath) } finally { initial.close() }
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const created = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 3, title: "数据库编辑",
            queries: [{
                id: "q",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id ASC",
                identity: "id",
            }],
            components: [{ id: "table", type: "table", title: "原始记录", queryId: "q" }],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const saved = await created.json()
    const workspace = origin + "/api/workspaces/" + saved.id
    const database = origin + "/api/database/"
    const errors = []
    const executions = []
    const cancellations = []
    const draftReads = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url() === origin + "/api/workspaces/preview") {
            draftReads.push(request.postDataJSON())
        }
        if (request.url() === database + "execute") executions.push(request.postDataJSON().executionId)
        if (request.url() === database + "cancel") cancellations.push(request.postDataJSON().executionId)
    })

    // Read the disposable fixture independently of the application's query cache and renderer.
    function verify([first, second, third], approved = [], file = path) {
        const db = new Database(file, { readonly: true, fileMustExist: true })
        try {
            assert.deepEqual(db.prepare("SELECT id, name, status FROM records ORDER BY id").raw().all(), [
                [1, first, "new"], [2, second, "done"], [3, third, "new"],
            ])
        } finally { db.close() }
        assert.deepEqual(executions, approved)
    }

    const button = (name) => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const sql = dialog.getByLabel("SQL 语句")
    const results = dialog.getByTestId("sql-results")
    const open = async (label) => {
        await openSqlEditor(page, { saved: true })
        if (label) await dialog.getByRole("combobox", { name: /查询与操作模板/ }).selectOption({ label })
        await sql.waitFor()
    }
    async function click(name, url, status = 200) {
        const [response] = await Promise.all([
            page.waitForResponse((r) => r.url() === url && r.request().method() === (url === workspace ? "PUT" : "POST")),
            button(name).click(),
        ])
        assert.equal(response.status(), status, await response.text())
        return response.json()
    }
    const save = async (name) => {
        const updated = await click(name, workspace)
        await dialog.waitFor({ state: "hidden" })
        return updated.document
    }
    const preview = "预览结果或影响"
    const prepare = async (target = source) => {
        const ticket = await click(preview, database + "prepare")
        await button("确认更新 1 条").waitFor()
        assert.equal(ticket.count, 1)
        assert.equal(ticket.datasourceId, target.id)
        assert.equal(ticket.table, "records")
        await dialog.getByText("数据源 ID " + target.id, { exact: true }).waitFor()
        return ticket.executionId
    }
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await dialog.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    await button("已选择 1 个数据源，验收测试库，更改选择").waitFor()
    assert.equal(await button("SQL").count(), 0)
    assert.equal(await sql.count(), 0)
    // The independent launch button is gone. Explicit assistant proposals still require review.
    await page.route("**/api/assistant/turns", route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: randomUUID(),
        blocks: [{ kind: "sql", sourceId: source.id, table: "records", operation: "select",
            sql: "SELECT id FROM records", text: "请核对查询。" }],
    } }), { times: 1 })
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("准备查看记录编号的查询提案")
    await button("发送").click()
    await button("核对 SQL 提案").click()
    await sql.waitFor()
    assert.equal(await sql.inputValue(), "SELECT id FROM records")
    assert.deepEqual(draftReads, [])
    assert.deepEqual(executions, [])
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await page.getByRole("region", { name: "原始记录" }).getByText("Alpha", { exact: true }).waitFor()
    await openSqlEditor(page, { keyboard: true })
    const select = "SELECT id, name, ROW_NUMBER() OVER (ORDER BY id ASC) AS seq FROM records ORDER BY id ASC"
    await sql.fill(select)
    await click(preview, origin + "/api/workspaces/preview")
    await results.waitFor()
    assert.deepEqual(await results.locator("tbody tr").first().locator("td").allTextContents(), ["1", '"Alpha"', "1"])
    await dialog.getByLabel("组件标题").fill("编号排序")
    const added = await save("添加到工作台")
    assert.equal(added.queries.length, 2)
    assert.equal(added.queries[1].sql, select)
    assert.deepEqual(added.queries[1].fields, ["id", "name", "seq"])
    await open("查询 · 编号排序")
    assert.equal(await sql.inputValue(), select)
    const descending = select.replace(/ASC$/, "DESC")
    await sql.fill(descending)
    await click(preview, origin + "/api/workspaces/preview")
    await results.waitFor()
    assert.deepEqual(await results.locator("tbody tr").first().locator("td").allTextContents(), ["3", '"Gamma"', "3"])
    const edited = await save("应用查询修改")
    assert.deepEqual(edited.queries, [saved.document.queries[0], { ...added.queries[1], sql: descending }])
    assert.deepEqual(edited.components, added.components)
    assert.equal(draftReads.length, 2, "Only explicit SQL previews may read a draft during autosave")
    for (const [index, { componentId, document, baseline }] of draftReads.entries()) {
        assert.equal(baseline, undefined)
        assert.equal(document.components.length, 1)
        assert.equal(document.queries.length, 1)
        const [table] = document.components
        const [query] = document.queries
        assert.equal(componentId, table.id)
        assert.equal(table.type, "table")
        assert.equal(table.queryId, query.id)
        assert.equal(query.sql, [select, descending][index])
        assert.equal(query.limit, 10)
        assert.equal(query.offset, 0)
    }

    await open()
    const update = "UPDATE records SET name='Approved' WHERE id=1"
    const original = ["Alpha", "Beta", "Gamma"]
    const renamed = ["Approved", "Beta", "Gamma"]
    await sql.fill(update)
    await click(preview, database + "prepare", 403)
    await dialog.getByRole("alert").waitFor()
    verify(original)
    const permission = await click("表权限", database + "grant")
    assert.equal(permission.grant, null)
    const checkbox = (name) => dialog.getByRole("checkbox", { name, exact: true })
    await checkbox("更新").check()
    await checkbox("name").check()
    const authorized = await click("确认表权限", database + "authorize")
    assert.deepEqual(authorized.grant, { operations: ["update"], columns: ["name"], maxRows: 1 })
    await dialog.getByLabel("操作名称").fill("确认名称")
    const template = await save("保存操作模板")
    assert.deepEqual(template.sqlActions, [{ id: template.sqlActions[0].id, title: "确认名称", datasourceId: source.id, sql: update }])
    verify(original)

    await page.reload()
    await open("操作 · 确认名称")
    assert.equal(await sql.inputValue(), update)
    const cancelled = await prepare()
    const cells = await results.locator("tbody td").allTextContents()
    assert.match(cells[0], /Alpha/)
    assert.match(cells[1], /Approved/)
    verify(original)
    assert.equal((await click("取消写入", database + "cancel")).state, "cancelled")
    verify(original)
    const approved = await prepare()
    assert.notEqual(approved, cancelled)
    verify(original)
    assert.equal((await click("确认更新 1 条", database + "execute")).state, "succeeded")
    await dialog.getByText("已更新 1 条记录。").waitFor()
    verify(renamed, [approved])
    await button("返回编辑").click()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await page.getByRole("region", { name: "原始记录" }).getByText("Approved", { exact: true }).waitFor()

    await open("操作 · 确认名称")
    assert.equal(await sql.inputValue(), update)
    const repeat = await prepare()
    assert.notEqual(repeat, approved)
    verify(renamed, [approved])
    assert.deepEqual(cancellations, [cancelled], "Returning after a successful write must not cancel a completed ticket")
    const [closed] = await Promise.all([
        page.waitForResponse(database + "cancel"),
        page.keyboard.press("Escape"),
    ])
    assert.equal((await closed.json()).state, "cancelled")
    assert.deepEqual(cancellations, [cancelled, repeat])
    await dialog.waitFor({ state: "hidden" })
    await open("操作 · 确认名称")
    await sql.fill("UPDATE records SET name='Bulk'")
    await click(preview, database + "prepare", 409)
    verify(renamed, [approved])
    await click("表权限", database + "grant")
    await dialog.getByLabel("单次最多影响行数").fill("3")
    await click("确认表权限", database + "authorize")
    const batch = await click(preview, database + "prepare")
    assert.equal(batch.highRisk, true)
    const table = dialog.getByLabel(/请输入表名/)
    const confirm = button("确认更新 3 条")
    await table.waitFor()
    assert.ok(await confirm.isDisabled())
    await table.fill("orders")
    assert.ok(await confirm.isDisabled())
    await table.fill("records")
    assert.ok(await confirm.isEnabled())
    verify(renamed, [approved])

    // Commit in SQLite but lose both the response and the first automatic status check.
    await page.route(database + "execute", async (route) => {
        await route.fetch()
        await route.abort()
    }, { times: 1 })
    await page.route(database + "status", (route) => route.abort(), { times: 1 })
    await confirm.click()
    await dialog.getByText(/提交结果未知/).waitFor()
    const changed = ["Bulk", "Bulk", "Bulk"]
    verify(changed, [approved, batch.executionId])
    const recovered = await click("查询执行状态", database + "status")
    assert.equal(recovered.executionId, batch.executionId)
    assert.equal(recovered.state, "succeeded")
    await dialog.getByText("已更新 3 条记录。").waitFor()
    await button("返回编辑").click()
    await click("表权限", database + "grant")
    assert.equal((await click("撤销表权限", database + "authorize")).grant, null)
    await click(preview, database + "prepare", 403)
    verify(changed, [approved, batch.executionId])
    assert.deepEqual(cancellations, [cancelled, repeat])

    const duplicate = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: source.name, engine: "sqlite", config: { path: twinPath } },
    })
    assert.ok(duplicate.ok(), await duplicate.text())
    const twin = await duplicate.json()
    assert.notEqual(twin.id, source.id)
    assert.equal(twin.name, source.name)
    await page.setViewportSize({ width: 360, height: 640 })
    await page.reload()
    async function fits(control) {
        await control.waitFor()
        const dimensions = await control.evaluate((element) => {
            const root = document.documentElement
            const { left, right } = element.getBoundingClientRect()
            return { left, right, width: root.clientWidth, content: root.scrollWidth }
        })
        const { left, right, width, content } = dimensions
        assert.ok(left >= -1 && right <= width + 1 && content <= width + 1, JSON.stringify(dimensions))
    }
    await openSqlEditor(page, { fits, saved: true })
    const picker = dialog.getByRole("combobox", { name: /数据源/ })
    const label = ({ id, name }) => name + " [" + (source.id.slice(0, 8) === twin.id.slice(0, 8) ? id : id.slice(0, 8)) + "]"
    assert.equal(await picker.inputValue(), source.id)
    await picker.selectOption({ label: label(twin) })
    assert.equal(await picker.inputValue(), twin.id)
    await fits(picker)
    await sql.fill(update)
    await click(preview, database + "prepare", 403)
    await click("表权限", database + "grant")
    await checkbox("更新").check()
    await checkbox("name").check()
    await click("确认表权限", database + "authorize")
    // A grant alone cannot extend the saved workspace's source scope.
    await click(preview, database + "prepare", 403)
    verify(original, [approved, batch.executionId], twinPath)
    await sql.fill(select)
    await click(preview, origin + "/api/workspaces/preview")
    await results.waitFor()
    await dialog.getByLabel("组件标题").fill("副库记录")
    const linked = await save("添加到工作台")
    assert.equal(linked.queries.at(-1).datasourceId, twin.id)
    await open()
    await picker.selectOption({ label: label(twin) })
    await sql.fill(update)
    const abandoned = await prepare(twin)
    await fits(dialog)
    await fits(dialog.getByRole("heading", { name: label(twin) + " · records · 更新 1 条记录", exact: true }))
    await fits(dialog.getByText("数据源 ID " + twin.id, { exact: true }))
    await fits(button("取消写入"))
    await fits(button("确认更新 1 条"))
    assert.equal((await click("取消写入", database + "cancel")).executionId, abandoned)
    const priorExecutions = [approved, batch.executionId]
    verify(changed, priorExecutions)
    verify(original, priorExecutions, twinPath)
    await picker.selectOption({ label: label(source) })
    assert.equal(await picker.inputValue(), source.id)
    await click(preview, database + "prepare", 403)
    await picker.selectOption({ label: label(twin) })
    const second = await prepare(twin)
    assert.notEqual(second, abandoned)
    const outcome = await click("确认更新 1 条", database + "execute")
    assert.equal(outcome.executionId, second)
    assert.equal(outcome.state, "succeeded")
    await dialog.getByText("已更新 1 条记录。").waitFor()
    verify(changed, [...priorExecutions, second])
    verify(renamed, [...priorExecutions, second], twinPath)
    assert.deepEqual(cancellations, [cancelled, repeat, abandoned])
    await button("返回编辑").click()
    const reset = id => page.evaluate(id => {
        const channel = new BroadcastChannel("shuriva.source.preferences")
        channel.postMessage({ id })
        channel.close()
    }, id)
    const obsolete = await prepare(twin)
    const revoked = page.waitForResponse(database + "cancel")
    await reset(twin.id)
    assert.equal((await (await revoked).json()).executionId, obsolete)
    await results.waitFor({ state: "hidden" })
    assert.equal(await button("确认更新 1 条").count(), 0)
    await sql.fill(select)
    await click(preview, origin + "/api/workspaces/preview")
    await results.waitFor()
    await reset(twin.id)
    await results.waitFor({ state: "hidden" })
    assert.equal(await sql.inputValue(), select)
    verify(renamed, [...priorExecutions, second], twinPath)
    assert.equal((await info()).generationRequests, 0)
    assert.deepEqual(errors, [])
}
