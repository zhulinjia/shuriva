import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname } from "node:path"
import Database from "better-sqlite3"

async function fixture(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    const path = realpathSync((await (await page.request.get(origin + "/test-info")).json()).path)
    assert.equal(dirname(dirname(path)), realpathSync(tmpdir()))
    assert.match(basename(dirname(path)), /^shuriva-browser-[a-zA-Z0-9]{6}$/)
    assert.equal(basename(path), "records.sqlite")
    async function post(endpoint, data) {
        const response = await page.request.post(origin + "/api/" + endpoint, {
            headers: { origin, "x-shuriva-request": "1" }, data,
        })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const target = { datasourceId: source.id, table: "records" }
    const { revision, snapshot, editor } = await post("database/grant", target)
    await post("database/authorize", {
        ...target, revision, snapshot, metadataRevision: editor.metadataRevision, confirmed: true,
        grant: { operations: ["insert"], columns: ["name"], maxRows: 1 },
    })
    const form = { keyField: "id", operations: ["insert"], fields: [{ field: "name", label: "姓名", required: true }] }
    const { id } = await post("workspaces", {
        version: 3, title: "新增登记",
        queries: [{ id: "q", ...target, fields: ["id", "name", "status"], operation: { id: "data.query", version: 2 }, identity: "id",
                sql: "SELECT id, name, status FROM records ORDER BY id" }],
        components: [{ id: "list", type: "table", title: "记录表", queryId: "q", form }],
    })
    function records() {
        const db = new Database(path, { readonly: true, fileMustExist: true })
        try { return db.prepare("SELECT name FROM records ORDER BY id").pluck().all() }
        finally { db.close() }
    }
    return { id, records }
}

const button = (scope, name) => scope.getByRole("button", { name, exact: true })
const region = (page, name) => page.getByRole("region", { name, exact: true })

async function addComponents(page, endpoint) {
    const layout = page.getByRole("dialog", { name: /调整布局/ })
    async function choose(title, action) {
        await button(layout, "管理组件 " + title).click()
        await page.getByRole("menuitem", { name: action, exact: true }).click()
        await page.getByRole("menu").waitFor({ state: "hidden" })
    }
    await button(page, "调整布局").click()
    for (const [action, title] of [["添加独立表单", "快速登记"], ["添加新增按钮", "新增客户"]]) {
        await choose("记录表", action)
        const setup = page.getByRole("dialog", { name: "选择新增字段" })
        await setup.getByLabel("name标签").waitFor()
        assert.equal(await setup.getByLabel("name标签").inputValue(), "姓名")
        assert.ok(await setup.getByLabel("name必填").isChecked())
        await button(setup, "添加到布局").click()
        await choose("新增 · 记录表", "重命名")
        await layout.getByLabel("组件名称").fill(title)
        await button(layout, "确定").click()
    }
    const write = page.waitForResponse(response => response.url() === endpoint && response.request().method() === "PUT")
    await button(layout, "应用布局").click()
    const response = await write
    assert.ok(response.ok(), await response.text())
    const { document } = await response.json()
    const newBlocks = document.components.filter(item => item.form?.standalone)
    assert.deepEqual(newBlocks.map(item => item.form.standalone).sort(), ["button", "form"])
    assert.equal(new Set(document.components.map(item => item.queryId)).size, 3)
    await layout.waitFor({ state: "hidden" })
}

async function checkHistory(page, endpoint) {
    const log = await (await page.request.get(endpoint + "/logs?kind=operation")).json()
    assert.ok(log.items.some(item => item.code === "db_cancel" && item.outcome === "cancelled"))
    assert.ok(log.items.some(item => item.code === "db_prepare" && item.outcome === "pending"))
    assert.ok(log.items.some(item => item.code === "db_execute" && item.outcome === "succeeded"))
    assert.doesNotMatch(JSON.stringify(log), /FirstDraft|ConfirmedName|records|token|password|values|executionId/)
    const response = page.waitForResponse(endpoint + "/database-history")
    await button(page, "操作记录").click()
    const dialog = page.getByRole("dialog", { name: "操作记录" })
    await dialog.getByText("已成功", { exact: true }).waitFor()
    await dialog.getByText("已取消", { exact: true }).waitFor()
    const entries = await (await response).json()
    assert.deepEqual(entries.map(entry => entry.state), ["succeeded", "cancelled"])
    assert.doesNotMatch(JSON.stringify(entries), /FirstDraft|ConfirmedName|records|token|password|values/)
    const refresh = page.waitForResponse(endpoint + "/database-history")
    await button(dialog, "刷新记录").click()
    assert.equal((await refresh).status(), 200)
    await dialog.getByRole("tab", { name: "API 接口" }).click()
    await dialog.getByText("暂无接口操作记录").waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await button(page, "版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await history.getByText(/新增表单 · 仅在已保存/).waitFor()
    await history.getByText(/新增按钮 · 仅在已保存/).waitFor()
    assert.equal(await button(history, "新增客户").count(), 0)
    assert.equal(await history.getByRole("textbox", { name: "姓名" }).count(), 0)
}

async function renameWorkspace(page, endpoint, name) {
    await button(page, "修改工作台标题").click()
    await page.getByLabel("工作台标题", { exact: true }).fill("客户登记")
    const write = page.waitForResponse(response => response.url() === endpoint && response.request().method() === "PUT")
    await button(page, "应用标题").click()
    const response = await write
    assert.ok(response.ok(), await response.text())
    const saved = await response.json()
    assert.equal(saved.document.title, "客户登记")
    await page.getByRole("heading", { name: "客户登记", exact: true }).waitFor()
    await name.waitFor()
    assert.equal(await name.inputValue(), "FirstDraft")
    return saved.revision
}

export default async function standaloneForm(page, origin) {
    await page.setViewportSize({ width: 1366, height: 830 })
    const { id, records } = await fixture(page, origin)
    const endpoint = origin + "/api/workspaces/" + id
    const reads = [], writes = [], errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if ([endpoint + "/query", endpoint + "/versions/query"].includes(request.url())) reads.push(request.postDataJSON().componentId)
        if (request.url() === origin + "/api/database/execute") writes.push(request.postDataJSON())
    })
    await page.goto(origin + "/community?workspace=" + id)
    await region(page, "记录表").getByText("Alpha", { exact: true }).waitFor()
    await addComponents(page, endpoint)
    const inline = region(page, "快速登记")
    const name = inline.getByRole("textbox", { name: "姓名" })
    await name.fill("FirstDraft")
    const revision = await renameWorkspace(page, endpoint, name)
    const prepare = page.waitForRequest(origin + "/api/database/prepare")
    await button(inline, "预览新增").click()
    const prepared = (await prepare).postDataJSON()
    assert.deepEqual(prepared.workspace, { id, revision })
    assert.deepEqual(prepared.values, { name: "FirstDraft" })
    const preview = page.getByRole("dialog", { name: "快速登记" })
    await button(preview, "确认新增 1 条").waitFor()
    const initial = ["Alpha", "Beta", "Gamma"]
    assert.deepEqual(records(), initial)
    await button(preview, "取消写入").click()
    await preview.waitFor({ state: "hidden" })
    assert.equal(await name.inputValue(), "FirstDraft")
    assert.deepEqual(records(), initial)
    assert.deepEqual(writes, [])
    await button(page, "新增客户").click()
    const modal = page.getByRole("dialog", { name: "新增客户" })
    await modal.getByRole("textbox", { name: "姓名" }).fill("ConfirmedName")
    await button(modal, "预览新增").click()
    const confirm = button(modal, "确认新增 1 条")
    await confirm.waitFor()
    assert.deepEqual(records(), initial)
    assert.deepEqual(writes, [])
    await confirm.click()
    await modal.getByText("已新增 1 条记录。").waitFor()
    assert.deepEqual(records(), [...initial, "ConfirmedName"])
    assert.deepEqual(writes.map(write => write.confirmed), [true])
    await button(modal.locator("section"), "关闭").click()
    await region(page, "记录表").getByText("ConfirmedName", { exact: true }).waitFor()
    assert.equal(await name.inputValue(), "FirstDraft")
    await checkHistory(page, endpoint)
    assert.ok(reads.length && reads.every(component => component === "list"))
    assert.deepEqual(writes.map(write => write.confirmed), [true])
    assert.deepEqual(errors, [])
}
