import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function workspaceForm(page, origin) {
    page.setDefaultTimeout(10_000)
    await page.clock.install()
    const headers = { origin, "x-shuriva-request": "1" }
    const database = origin + "/api/database/"
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const { path } = await (await page.request.get(origin + "/test-info")).json()
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const target = { datasourceId: source.id, table: "records" }
    const operations = ["insert", "update", "delete"]
    const grant = { operations, columns: ["name"], maxRows: 2 }
    const { snapshot } = await (await page.request.post(database + "grant", { headers, data: target })).json()
    const authorized = await page.request.post(database + "authorize", {
        headers, data: { ...target, confirmed: true, revision: null, grant, snapshot },
    })
    assert.equal(authorized.status(), 200, await authorized.text())
    assert.deepEqual((await authorized.json()).grant, grant)
    const form = { keyField: "id", operations, updateEntry: "both", fields: [{ field: "id", input: "number" },
        { field: "name", label: "姓名", required: true },
        // A date input normalizes the original non-date string to empty. Unedited fields must not be submitted.
        { field: "status", input: "date", label: "可选日期" }] }
    const created = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "记录操作",
            queries: [{ id: "q", ...target, fields: ["id", "name", "status"], operation: { id: "data.query", version: 2 }, identity: "id",
                sql: "SELECT id, name, status FROM records ORDER BY id" }],
            components: [{ id: "table", type: "table", title: "原始记录", queryId: "q", form,
                columns: [{ field: "id", hidden: true }] }],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const saved = await created.json()
    const errors = []
    const executions = []
    const cancellations = []
    const approved = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === database + "execute") executions.push(request.postDataJSON().executionId)
        if (request.url() === database + "cancel") cancellations.push(request.postDataJSON().executionId)
    })
    const expected = [[1, "Alpha", "new"], [2, "Beta", "done"], [3, "Gamma", "new"]]
    // Verify each boundary against the disposable database, independent of the table cache.
    function verify() {
        const db = new Database(path, { readonly: true, fileMustExist: true })
        try {
            assert.deepEqual(db.prepare("SELECT id, name, status FROM records ORDER BY id").raw().all(), expected)
        } finally { db.close() }
        assert.deepEqual(executions, approved)
    }

    const button = name => page.getByRole("button", { name, exact: true })
    const table = page.getByRole("region", { name: "原始记录" })
    const cell = name => table.getByText(name, { exact: true })
    const editRow = table.getByRole("button", { name: "编辑此条记录", exact: true })
    const dialog = page.getByRole("dialog")
    const input = dialog.getByRole("textbox", { name: /姓名/ })
    async function click(name, action) {
        const [response] = await Promise.all([
            page.waitForResponse(r => r.url() === database + action && r.request().method() === "POST"),
            button(name).click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        if (action === "prepare") {
            const request = response.request().postDataJSON()
            assert.equal(request.componentId, "table")
            assert.deepEqual(request.workspace, { id: saved.id, revision: saved.revision })
            assert.equal("sql" in request, false)
            assert.equal("id" in request.values, false)
            assert.equal("status" in request.values, false)
        }
        return response.json()
    }
    async function prepare(operation, label) {
        const preview = await click("预览修改", "prepare")
        assert.equal(preview.operation, operation)
        assert.equal(preview.datasourceId, source.id)
        assert.equal(preview.table, "records")
        assert.equal(preview.count, 1)
        await button("确认" + label + " 1 条").waitFor()
        verify()
        return preview.executionId
    }
    async function confirm(label, id) {
        approved.push(id)
        assert.equal((await click("确认" + label + " 1 条", "execute")).state, "succeeded")
        await dialog.getByText("已" + label + " 1 条记录。").waitFor()
        verify()
        await button("关闭").click()
        await dialog.waitFor({ state: "hidden" })
    }
    async function select(index) {
        const selected = table.getByRole("button", { name: "清空选择", exact: true })
        if (await selected.isVisible()) await selected.click()
        await table.getByRole("checkbox", { name: "选择第 " + index + " 行", exact: true }).click()
    }

    await page.goto(origin + "/community?workspace=" + saved.id)
    await cell("Alpha").waitFor()
    if (await button("收起 AI").isVisible()) await button("收起 AI").click()
    assert.ok(await button("编辑记录").isDisabled())
    assert.ok(await button("删除记录").isDisabled())
    assert.equal(await editRow.count(), 3)
    // The single-row shortcut must ignore an existing selection, even when two records are checked.
    await select(1)
    await table.getByRole("checkbox", { name: "选择第 3 行", exact: true }).click()
    await editRow.nth(1).click()
    assert.equal(await input.inputValue(), "Beta")
    await input.fill("Changed Beta")
    const request = page.waitForRequest(r => r.url() === database + "prepare")
    const beta = await prepare("update", "更新")
    assert.deepEqual((await request).postDataJSON().keys, [2])
    assert.match(await dialog.getByTestId("sql-results").innerText(), /Beta.*Changed Beta/s)
    assert.equal((await click("取消写入", "cancel")).state, "cancelled")
    await dialog.waitFor({ state: "hidden" })
    assert.ok(await table.getByRole("checkbox", { name: "选择第 1 行", exact: true }).isChecked())
    assert.ok(await table.getByRole("checkbox", { name: "选择第 3 行", exact: true }).isChecked())
    verify()
    await select(1)
    await button("编辑记录").click()
    assert.equal(await input.inputValue(), "Alpha")
    await input.fill("Cancelled")
    const cancelled = await prepare("update", "更新")
    const changes = dialog.getByTestId("sql-results")
    assert.match(await changes.innerText(), /Alpha.*Cancelled/s)
    assert.equal((await click("取消写入", "cancel")).state, "cancelled")
    await dialog.waitFor({ state: "hidden" })
    verify()
    await cell("Alpha").waitFor()

    await select(1)
    await button("编辑记录").click()
    assert.equal(await input.inputValue(), "Alpha")
    await input.fill("Approved")
    const update = await prepare("update", "更新")
    assert.notEqual(update, cancelled)
    expected[0][1] = "Approved"
    await confirm("更新", update)
    await cell("Approved").waitFor()

    await button("新增记录").click()
    assert.equal(await input.inputValue(), "")
    await input.fill("Delta")
    const insert = await prepare("insert", "新增")
    expected.push([4, "Delta", null])
    await confirm("新增", insert)
    await cell("Delta").waitFor()

    await select(4)
    await button("删除记录").click()
    const remove = await prepare("delete", "删除")
    assert.match(await changes.innerText(), /Delta/)
    expected.pop()
    await confirm("删除", remove)
    await cell("Delta").waitFor({ state: "hidden" })
    await cell("Approved").waitFor()
    assert.deepEqual(cancellations, [beta, cancelled])

    // The user authorized this attempt, but the execute request never reached
    // the server. Its real status is still pending and cancellation must work.
    await select(1)
    await button("编辑记录").click()
    await input.fill("Interrupted")
    const interrupted = await prepare("update", "更新")
    approved.push(interrupted)
    await page.route(database + "execute", route => route.abort("failed"), { times: 1 })
    const status = await click("确认更新 1 条", "status")
    assert.equal(status.executionId, interrupted)
    assert.equal(status.state, "pending")
    await dialog.getByText(/尚未提交/).waitFor()
    // This time the server receives the request, but its response is lost.
    // The dialog must resolve the same execution rather than retry a write.
    await page.route(database + "cancel", async route => {
        await route.fetch()
        await route.abort("failed")
    }, { times: 1 })
    const recovered = page.waitForResponse(r => r.url() === database + "status")
    await button("取消写入").click()
    const finalStatus = await (await recovered).json()
    assert.equal(finalStatus.executionId, interrupted)
    assert.equal(finalStatus.state, "cancelled")
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(cancellations, [beta, cancelled, interrupted])
    verify()

    // In a partial view insertion is independent of selection. A hidden editable
    // field blocks a single prefill, but a blank, explicitly selected batch is safe.
    const partial = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "部分视图记录操作",
            queries: [{ id: "q", ...target, fields: ["id", "name", "status"], operation: { id: "data.query", version: 2 }, identity: "id",
                sql: "SELECT id, name, status FROM records ORDER BY id" }],
            components: [{ id: "table", type: "table", title: "原始记录", queryId: "q", form,
                columns: [{ field: "status", hidden: true }],
                recordView: { kind: "alert", valueField: "id", operator: "gt", threshold: 1 } }],
        },
    })
    assert.equal(partial.status(), 201, await partial.text())
    const other = await partial.json()
    await page.goto(origin + "/community?workspace=" + other.id)
    await cell("Beta").waitFor()
    if (await button("收起 AI").isVisible()) await button("收起 AI").click()
    assert.equal(await table.getByRole("checkbox").count(), 0)
    assert.equal(await editRow.count(), 0)
    assert.equal(await button("编辑记录").count(), 0)
    assert.equal(await button("删除记录").count(), 0)
    await button("新增记录").click()
    assert.equal(await input.inputValue(), "")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await button("切换为表格").click()
    await select(1)
    assert.ok(await button("编辑记录").isDisabled())
    assert.ok(await editRow.nth(1).isDisabled())
    await table.getByText(/编辑前请显示表单原始字段/).waitFor()
    await table.getByRole("checkbox", { name: "选择第 2 行", exact: true }).click()
    await button("编辑记录").click()
    await dialog.getByRole("checkbox", { name: /姓名/ }).click()
    assert.equal(await input.inputValue(), "")
    await input.fill("Batch")
    const prepared = page.waitForResponse(r => r.url() === database + "prepare")
    await button("预览修改").click()
    const response = await prepared
    assert.equal(response.status(), 200, await response.text())
    assert.deepEqual(response.request().postDataJSON().values, { name: "Batch" })
    assert.deepEqual(response.request().postDataJSON().keys, [1, 2])
    assert.equal((await response.json()).count, 2)
    assert.equal((await click("取消写入", "cancel")).state, "cancelled")
    await dialog.waitFor({ state: "hidden" })
    verify()

    // Card and list views use the same saved revision and confirmation path as the table.
    for (const kind of ["cards", "list"]) {
        const view = await page.request.post(origin + "/api/workspaces", {
            headers, data: {
                version: 2, title: "逐条编辑 " + kind, queries: saved.document.queries,
                components: [{ ...saved.document.components[0], recordView: { kind, titleField: "name" },
                    form: { ...form, operations: ["update"], updateEntry: "row" } }],
            },
        })
        assert.equal(view.status(), 201, await view.text())
        const workspace = await view.json()
        await page.goto(origin + "/community?workspace=" + workspace.id)
        await cell("Approved").waitFor()
        if (await button("收起 AI").isVisible()) await button("收起 AI").click()
        await select(1)
        assert.equal(await button("编辑记录").count(), 0)
        assert.equal(await editRow.count(), 3)
        await table.locator("article").nth(1).getByRole("button", { name: "编辑此条记录" }).click()
        assert.equal(await input.inputValue(), expected[1][1])
        await input.fill("Edited " + kind)
        const [rowPreview] = await Promise.all([
            page.waitForResponse(r => r.url() === database + "prepare"),
            button("预览修改").click(),
        ])
        assert.equal(rowPreview.status(), 200, await rowPreview.text())
        const payload = rowPreview.request().postDataJSON()
        assert.deepEqual(payload.workspace, { id: workspace.id, revision: workspace.revision })
        assert.deepEqual(payload.keys, [2])
        assert.deepEqual(payload.values, { name: "Edited " + kind })
        await button("确认更新 1 条").waitFor()
        verify()
        if (kind === "cards") {
            expected[1][1] = "Edited cards"
            await confirm("更新", (await rowPreview.json()).executionId)
        } else {
            assert.equal((await click("取消写入", "cancel")).state, "cancelled")
            await dialog.waitFor({ state: "hidden" })
            verify()
        }
        await cell("Edited cards").waitFor()
        await button("切换为表格").click()
        await editRow.nth(1).click()
        assert.equal(await input.inputValue(), "Edited cards")
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
        assert.equal(await button("编辑记录").count(), 0)
    }

    // A display replacement is local to its table. It must not allow raw values to be
    // prefilled in a row editor, nor disable normal editing on an independent table.
    const protectedViews = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "记录操作范围", queries: saved.document.queries,
            components: [
                { ...saved.document.components[0], recordView: { kind: "cards", titleField: "name" },
                    columns: [{ field: "name", label: "姓名", displayPlan: { version: 1, rules: [{
                        id: crypto.randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: "Approved" },
                        then: { op: "literal", value: "姓名已替换" },
                    }] } }] },
                { ...saved.document.components[0], id: "independent", title: "工具栏编辑", form: { ...form, updateEntry: "toolbar" } },
            ],
        },
    })
    assert.equal(protectedViews.status(), 201, await protectedViews.text())
    await page.goto(origin + "/community?workspace=" + (await protectedViews.json()).id)
    await cell("姓名已替换").waitFor()
    assert.ok(await editRow.first().isDisabled())
    await table.getByText(/编辑前请显示表单原始字段/).waitFor()
    const independent = page.getByRole("region", { name: "工具栏编辑" })
    await independent.getByRole("checkbox", { name: "选择第 1 行", exact: true }).click()
    assert.equal(await independent.getByRole("button", { name: "编辑此条记录" }).count(), 0)
    await independent.getByRole("button", { name: "编辑记录" }).click()
    assert.equal(await input.inputValue(), "Approved")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    verify()

    // A normal refresh tick must leave an open input intact. A source reset
    // from another page invalidates both visible and still arriving previews.
    await page.goto(origin + "/community?workspace=" + saved.id)
    await cell("Approved").waitFor()
    if (await button("收起 AI").isVisible()) await button("收起 AI").click()
    await setAutoRefresh(page, table, 30)
    await button("新增记录").click()
    await input.fill("Unsubmitted")
    await page.clock.fastForward(31_000)
    assert.equal(await input.inputValue(), "Unsubmitted")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await setAutoRefresh(page, table, 0)

    async function resetSource() {
        const read = page.waitForResponse(r => r.url() === origin + "/api/workspaces/" + saved.id + "/query"
            && r.request().headers()["x-shuriva-page-info"] === "1")
        await page.evaluate(id => {
            const channel = new BroadcastChannel("shuriva.source.preferences")
            channel.postMessage({ id, sender: "other-page", kind: "preferences" })
            channel.close()
        }, source.id)
        return read
    }
    const cancelledPreview = id => page.waitForRequest(r => r.url() === database + "cancel" && r.postDataJSON().executionId === id)
    await select(1)
    await button("编辑记录").click()
    await input.fill("Late")
    const received = Promise.withResolvers()
    const release = Promise.withResolvers()
    await page.route(database + "prepare", async route => {
        const preview = await route.fetch()
        received.resolve(preview)
        await release.promise
        await route.fulfill({ response: preview })
    }, { times: 1 })
    try {
        await button("预览修改").click()
        const late = await received.promise
        assert.equal(late.status(), 200, await late.text())
        const cancelledLate = cancelledPreview((await late.json()).executionId)
        assert.equal((await resetSource()).status(), 200)
        await dialog.waitFor({ state: "hidden" })
        release.resolve()
        await cancelledLate
    } finally { release.resolve() }
    await cell("Approved").waitFor()
    assert.equal(await dialog.count(), 0)
    verify()

    await editRow.first().click()
    await input.fill("Revoked")
    const revoked = await prepare("update", "更新")
    assert.match(await changes.innerText(), /Approved.*Revoked/s)
    const resource = origin + "/api/datasources/" + source.id
    const { preferences } = await (await page.request.get(resource + "/schema")).json()
    const access = { version: 3, tables: [{ name: "records", columns: [{ name: "id", allowAiValues: false, permissionOrigin: "auto" }] }] }
    const restricted = await page.request.put(resource + "/metadata", { headers, data: { ...preferences, access } })
    assert.equal(restricted.status(), 200, await restricted.text())
    const [denied] = await Promise.all([resetSource(), cancelledPreview(revoked)])
    assert.ok([400, 403, 409].includes(denied.status()))
    assert.doesNotMatch(await denied.text(), /Approved|Beta|Edited cards|Gamma/)
    await dialog.waitFor({ state: "hidden" })
    await cell("Approved").waitFor({ state: "hidden" })
    assert.equal(await page.getByTestId("sql-results").count(), 0)
    verify()
    assert.deepEqual(errors, [])
}
