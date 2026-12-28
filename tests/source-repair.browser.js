import assert from "node:assert/strict"
import { realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname } from "node:path"
import Database from "better-sqlite3"
import { grantFixture } from "./fixtures/browser-access.js"

const button = (scope, name) => scope.getByRole("button", { name, exact: true })
const region = (scope, name) => scope.getByRole("region", { name, exact: true })

async function setup(page, origin) {
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const response = await page.request.post(origin + "/api/workspaces", {
        headers, data: {
            version: 2, title: "核对字段变更",
            queries: [{
                id: "records",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records",
                identity: "id",
            }],
            components: ["客户目录", "客户清单"].map((title, index) => ({
                id: "list" + index, type: "table", title, queryId: "records", columns: [{ field: "name", label: "姓名" }],
            })),
        },
    })
    assert.equal(response.status(), 201, await response.text())
    const { id, revision, document } = await response.json()
    await page.goto(origin + "/community?workspace=" + id)
    await region(page, "客户目录").getByRole("cell", { name: "Alpha" }).waitFor()
    await button(page, "数据源").click()
    await page.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
    await button(page, "确认当前结构").click()
    await button(page, "确认当前结构").waitFor({ state: "hidden" })
    return { id, source, revision, document }
}

async function renameFields(page, origin) {
    const path = realpathSync((await (await page.request.get(origin + "/test-info")).json()).path)
    assert.equal(dirname(dirname(path)), realpathSync(tmpdir()))
    assert.match(basename(dirname(path)), /^shuriva-browser-[a-zA-Z0-9]{6}$/)
    assert.equal(basename(path), "records.sqlite")
    assert.equal(statSync(path).nlink, 1)
    const db = new Database(path, { fileMustExist: true })
    try {
        db.transaction(() => {
            db.exec("ALTER TABLE records RENAME COLUMN name TO customer_name")
            db.exec("ALTER TABLE records RENAME COLUMN status TO phase")
            for (let i = 0; i < 21; i++) db.exec("ALTER TABLE records ADD COLUMN s" + i + " TEXT")
        })()
    } finally { db.close() }
    await button(page, "刷新结构").click()
    await page.getByText("数据结构变更", { exact: true }).waitFor()
}

async function preview(page, dialog, path) {
    await button(dialog, "检查依赖").click()
    const field = dialog.getByLabel("records.name 替换为", { exact: true })
    await field.selectOption("customer_name")
    assert.equal(await dialog.getByRole("combobox").count(), 2)
    const status = dialog.getByLabel("records.status 替换为", { exact: true })
    assert.equal(await status.locator('option[value="phase"]').count(), 0)
    await button(dialog, "records.status 输入其他字段名").click()
    await status.fill("phase")
    const [response] = await Promise.all([page.waitForResponse(path), button(dialog, "预览修复").click()])
    assert.ok(response.ok(), await response.text())
    const result = await response.json()
    assert.ok(result.confirm)
    assert.equal(result.changes.length, 4)
    assert.equal(response.request().postDataJSON().mappings.length, 2)
    await dialog.getByText("核对受影响的组件").waitFor()
    assert.equal(await dialog.getByText("name → customer_name", { exact: true }).count(), 2)
    return result
}

export default async function sourceRepair(page, origin) {
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const { id, source, revision, document } = await setup(page, origin)
    const path = origin + "/api/datasources/" + source.id + "/repair"
    const workspace = origin + "/api/workspaces/" + id
    const read = async () => (await page.request.get(workspace)).json()
    await renameFields(page, origin)
    const dialog = page.getByRole("dialog", { name: "工作台依赖" })
    // A rename invalidates the old field grants. Show the saved references only.
    await button(page, "工作台依赖").click()
    await button(dialog, "检查依赖").click()
    await dialog.getByText("需手动处理").waitFor()
    const blocked = await dialog.innerText()
    assert.match(blocked, /records\.name.*权限/)
    assert.match(blocked, /records\.status.*权限/)
    assert.doesNotMatch(blocked, /customer_name|phase/)
    assert.equal(await dialog.getByRole("combobox").count(), 0)
    assert.equal(await button(dialog, "预览修复").count(), 0)
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await grantFixture(page, origin, source.id)
    await button(page, "刷新结构").click()
    await button(page, "工作台依赖").click()
    assert.equal((await preview(page, dialog, path)).revision, revision)
    await button(dialog, "取消修复").click()
    await button(dialog, "检查依赖").waitFor()
    const before = await read()
    assert.equal(before.revision, revision)
    assert.deepEqual(before.document, document)
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await button(page, "确认当前结构").click()
    await button(page, "确认当前结构").waitFor({ state: "hidden" })
    await page.setViewportSize({ width: 390, height: 700 })
    await button(page, "工作台依赖").click()
    const candidate = await preview(page, dialog, path)
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    const [response] = await Promise.all([page.waitForResponse(path), button(dialog, "确认修复").click()])
    assert.ok(response.ok(), await response.text())
    assert.equal(response.request().postDataJSON().confirm, candidate.confirm)
    await dialog.getByText(/已修复，工作台已保存为版本/).waitFor()
    await dialog.getByText("未发现依赖异常").waitFor()
    const after = await read()
    assert.equal(after.revision, revision + 1)
    assert.deepEqual(after.document.queries[0].fields, ["id", "customer_name", "phase"])
    for (const block of after.document.components) assert.deepEqual(block.columns, [{ field: "customer_name", label: "姓名" }])
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + id)
    for (const title of ["客户目录", "客户清单"]) await region(page, title).getByRole("cell", { name: "Alpha" }).waitFor()
    await button(page, "版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await button(history, "查看版本 " + after.revision + "（当前）").waitFor()
    await button(history, "查看版本 " + revision).waitFor()
    assert.deepEqual(errors, [])
}
