import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

async function manage(page, origin) {
    await page.goto(origin + "/community")
    if (page.viewportSize().width === 360) await page.getByRole("button", { name: "打开导航" }).click()
    await page.getByRole("button", { name: "数据源", exact: true }).click()
    await page.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
    await page.locator("main aside").getByRole("button", { name: /^records/ }).click()
    await page.getByRole("tab", { name: "权限与分析" }).click()
    await page.getByRole("table", { name: "字段权限" }).waitFor()
}

async function save(page) {
    const [response] = await Promise.all([
        page.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
        page.getByRole("button", { name: "保存更改", exact: true }).click(),
    ])
    assert.equal(response.status(), 200, await response.text())
    await page.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
    return response.json()
}

const policy = (preferences, table = "records") => preferences.access.tables.find(t => t.name === table)

async function fits(container) {
    const size = await container.evaluate(el => ({
        width: el.clientWidth, content: el.scrollWidth,
        viewport: window.innerWidth, page: document.documentElement.scrollWidth,
    }))
    assert.ok(size.width + 1 >= size.content && size.page <= size.viewport + 1, JSON.stringify(size))
}

export default async function tablePermissions(initial, origin) {
    const context = await initial.context().browser().newContext({ viewport: { width: 1280, height: 720 } })
    try {
        await verify(await context.newPage(), origin)
    } finally {
        await context.close()
    }
}

async function verify(page, origin) {
    page.setDefaultTimeout(12_000)
    const { id, checkbox, errors, writes } = await openTable(page, origin)
    const workspace = origin + "/api/workspaces/" + id
    const { revision } = await (await page.request.get(workspace)).json()
    const query = () => page.request.post(workspace + "/query", {
        headers: { origin, "x-shuriva-request": "1" }, data: { componentId: "list", revision },
    })
    await manage(page, origin)
    await fits(page.getByRole("tabpanel"))
    const toggle = checkbox("允许读取此表")
    const sidebar = checkbox("允许读取 records")
    assert.ok(await toggle.isChecked() && await sidebar.isChecked())
    await toggle.uncheck()
    assert.ok(!(await sidebar.isChecked()))
    assert.ok(await page.getByRole("button", { name: "字段分析" }).isDisabled())
    assert.equal(await page.getByRole("table", { name: "字段权限" }).count(), 0)
    const restricted = await save(page)
    assert.equal(policy(restricted), undefined)
    assert.ok([400, 403, 409].includes((await query()).status()))
    await sidebar.check()
    assert.ok(await toggle.isChecked())
    assert.ok(await checkbox("当前结果全部读取").isChecked())
    assert.ok(!(await checkbox("当前结果全部AI 取值").isChecked()))
    const restored = await save(page)
    assert.ok(policy(restored).columns.every(field => !field.allowAiValues && field.permissionOrigin === "user"))
    const rows = await query()
    assert.equal(rows.status(), 200, await rows.text())
    await manage(page, origin)
    await page.getByLabel("搜索表或视图").fill("records")
    const bulk = checkbox("允许读取当前结果中的全部表和字段")
    await bulk.uncheck()
    const after = await save(page)
    assert.deepEqual(after.access.tables, restricted.access.tables)
    assert.deepEqual(errors, [])
    assert.ok(writes.every(url => url.endsWith("/metadata")))
}
