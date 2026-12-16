import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

async function fits(container) {
    const sizes = await container.evaluate(panel => ({
        viewport: window.innerWidth,
        page: document.documentElement.scrollWidth,
        panel: panel.clientWidth,
        content: panel.scrollWidth,
    }))
    assert.ok(sizes.page <= sizes.viewport + 1 && sizes.content <= sizes.panel + 1, JSON.stringify(sizes))
}

export default async function fieldPermissions(initial, origin) {
    const context = await initial.context().browser().newContext({ viewport: { width: 1280, height: 720 } })
    try {
        await verify(await context.newPage(), origin)
    } finally {
        await context.close()
    }
}

async function verify(page, origin) {
    page.setDefaultTimeout(12_000)
    const { button, checkbox, errors, writes } = await openTable(page, origin)
    const matrix = page.getByRole("table", { name: "字段权限" })
    const select = name => page.getByRole("combobox", { name, exact: true })
    const field = name => select(name + " 访问策略")
    const drawer = page.getByRole("dialog")
    const search = page.getByLabel("筛选权限字段")
    const apply = () => button("应用").click()
    const rule = access => access.tables.find(table => table.name === "records")
    const table = name => page.locator("main aside").getByRole("button", { name: new RegExp("^" + name) }).click()
    async function manage(target = page) {
        await target.goto(origin + "/community")
        await target.getByRole("button", { name: "数据源", exact: true }).click()
        await target.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
        await target.locator("main aside").getByRole("button", { name: /^records/ }).click()
        await target.getByRole("tab", { name: "权限与分析" }).click()
        await target.getByRole("table", { name: "字段权限" }).waitFor()
    }
    async function savePreferences(target = page) {
        const [response] = await Promise.all([
            target.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
            target.getByRole("button", { name: "保存更改", exact: true }).click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        await target.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
        return response.json()
    }
    const save = async target => (await savePreferences(target)).access

    await manage()
    await fits(page.getByRole("tabpanel"))
    assert.equal(await matrix.getByRole("columnheader").count(), 4)
    assert.equal(await field("name").inputValue(), "inherit")
    await checkbox("id AI").uncheck()
    const aiOnly = await savePreferences()
    assert.equal(aiOnly.access, undefined, "An AI-only exclusion must not activate table access policies")
    assert.deepEqual(aiOnly.aiScope.excluded, [{ name: "records", columns: ["id"] }])
    await manage()
    assert.ok(!(await checkbox("id AI").isChecked()))
    await checkbox("id AI").check()
    const resetAi = await savePreferences()
    assert.equal(resetAi.access, undefined)
    assert.deepEqual(resetAi.aiScope.excluded ?? [], [])
    assert.equal(writes.length, 2)

    await button("name 字段设置").click()
    await checkbox("name 导出").uncheck()
    await checkbox("name 排序").uncheck()
    await apply()
    const original = rule(await save()).columns
    assert.equal(original.length, 1)
    assert.equal(original[0].export, false)
    assert.equal(original[0].sort, false)

    await button("管理默认策略").click()
    await select("数据源默认策略").selectOption("hidden")
    await select("表默认策略").selectOption("blocked")
    await drawer.getByText(/records.*name/).waitFor()
    await apply()
    const updated = await save()
    assert.equal(updated.fieldDefault, "hidden")
    assert.equal(rule(updated).fieldDefault, "blocked")
    assert.deepEqual(rule(updated).columns, original)

    await manage()
    assert.equal(await field("name").inputValue(), "custom")
    assert.ok(await checkbox("id AI").isDisabled())
    await button("已自定义").click()
    assert.equal(await matrix.locator("tbody tr").count(), 1)
    await button("name 字段设置").click()
    assert.ok(!(await checkbox("name 导出").isChecked()) && !(await checkbox("name 排序").isChecked()))
    await button("取消").click()
    await button("全部").click()
    await table("orders")
    await button("管理默认策略").click()
    assert.equal(await select("数据源默认策略").inputValue(), "hidden")
    assert.equal(await select("表默认策略").inputValue(), "inherit")
    await button("取消").click()
    await table("records")

    await page.setViewportSize({ width: 360, height: 680 })
    await fits(page.getByRole("tabpanel"))
    await search.fill("missing")
    await page.getByText("没有匹配的字段", { exact: true }).waitFor()
    await search.fill("STAT")
    assert.equal(await matrix.locator("tbody tr").count(), 1)
    await field("status").selectOption("standard")
    await drawer.getByText(/新增字段权限.*明细/).waitFor()
    await fits(drawer)
    await page.keyboard.press("Escape")
    assert.equal(await field("status").inputValue(), "inherit")
    assert.ok(await checkbox("status AI").isDisabled())
    assert.equal(writes.length, 4, "Cancelling a wider policy must not persist it")
    await field("status").selectOption("standard")
    await apply()
    assert.ok(await checkbox("status AI").isEnabled())
    assert.equal(writes.length, 4, "Applying must only update the local draft")
    const changed = await save()
    assert.equal(rule(changed).columns.find(item => item.name === "status").read, true)
    // A temporary aggregate-only preset must not leave an independent write restriction behind.
    await field("status").selectOption("aggregate")
    await button("status 字段设置").click()
    assert.ok(await checkbox("status 聚合").isChecked() && !(await checkbox("status 可读").isChecked()))
    await button("恢复继承").click()
    assert.ok(await checkbox("status 可读").isDisabled())
    await apply()
    assert.ok(await checkbox("status AI").isDisabled())
    const restored = await save()
    assert.deepEqual(restored, updated)

    // Broadcast a real save from a second tab while an uncommitted field change is open.
    await search.clear()
    await field("name").selectOption("standard")
    await drawer.waitFor()
    assert.ok(await button("应用").isEnabled())
    const other = await page.context().newPage()
    try {
        other.on("pageerror", error => errors.push(error.message))
        await manage(other)
        await other.getByRole("button", { name: "name 字段设置" }).click()
        await other.getByRole("checkbox", { name: "name 脚本" }).uncheck()
        await other.getByRole("button", { name: "应用", exact: true }).click()
        const remote = await save(other)
        assert.equal(rule(remote).columns.find(item => item.name === "name").script, false)
        await drawer.getByText(/配置已更新/).waitFor()
        assert.ok(await button("应用").isDisabled())
        await button("取消").click()
        await button("name 字段设置").click()
        assert.ok(!(await checkbox("name 脚本").isChecked()))
        await button("取消").click()
    } finally {
        await other.close()
    }
    assert.equal(writes.length, 6)
    await verifyBatch(page, { button, checkbox, manage, savePreferences, rule })
    assert.equal(writes.length, 10)
    assert.ok(writes.every(url => url.endsWith("/metadata")))
    assert.deepEqual(errors, [])
}

async function verifyBatch(page, { button, checkbox, manage, savePreferences, rule }) {
    const drawer = page.getByRole("dialog", { name: "批量设置" })
    const search = page.getByLabel("筛选权限字段")
    const operation = drawer.getByRole("combobox", { name: "批量操作" })
    const chooseAll = drawer.getByRole("checkbox", { name: /全选当前结果/ })
    const scope = button("AI 范围")
    const selected = page.getByRole("radio", { name: "仅选择的表和字段" })
    const columns = preferences => rule(preferences.access).columns
    async function batchAi(mode) {
        await button("批量设置").click()
        await operation.selectOption(mode)
        assert.ok(await checkbox("选择 id").isDisabled() && await checkbox("选择 status").isDisabled())
        assert.ok(await button("应用").isDisabled())
        await chooseAll.check()
        assert.ok(await checkbox("选择 name").isChecked())
        assert.ok(!(await checkbox("选择 id").isChecked()) && !(await checkbox("选择 status").isChecked()))
        await button("应用").click()
        assert.ok(await checkbox("id AI").isDisabled() && await checkbox("status AI").isDisabled())
    }

    await search.fill("a")
    await button("批量设置").click()
    await fits(drawer)
    assert.equal(await operation.inputValue(), "denyWrite")
    assert.ok(await button("应用").isDisabled())
    assert.equal(await checkbox("选择 id").count(), 0)
    assert.ok(!(await checkbox("选择 name").isChecked()) && !(await checkbox("选择 status").isChecked()))
    await chooseAll.check()
    await button("应用").click()
    await search.clear()
    const afterWrite = await savePreferences()
    const restricted = columns(afterWrite)
    assert.deepEqual(restricted.map(c => c.name).sort(), ["name", "status"])
    assert.ok(restricted.every(c => c.write === false))
    const name = restricted.find(c => c.name === "name")
    assert.ok(name.export === false && name.script === false && name.sort === false)
    assert.ok(await checkbox("status AI").isDisabled(), "A write veto alone must not reopen a blocked field")

    await page.setViewportSize({ width: 1280, height: 720 })
    await batchAi("disableAi")
    const excluded = await savePreferences()
    assert.equal(excluded.aiScope.mode, "all")
    assert.deepEqual(excluded.aiScope.excluded, [{ name: "records", columns: ["name"] }])
    assert.deepEqual(excluded.access, afterWrite.access, "Changing AI visibility must not modify table or field permissions")
    await manage()
    assert.ok(!(await checkbox("name AI").isChecked()))
    await page.getByRole("tab", { name: "字段结构" }).click()
    await button("编辑说明").click()
    assert.equal(await page.getByRole("tabpanel").getByRole("checkbox").count(), 0)
    assert.equal(await scope.count(), 1, "The source header must keep a single AI scope control")
    assert.equal(await page.getByRole("tabpanel").getByRole("button", { name: "AI 范围" }).count(), 0)
    await button("预览结构").click()
    await page.getByRole("tab", { name: "权限与分析" }).click()
    await scope.click()
    await selected.click()
    await selected.waitFor({ state: "hidden" })
    assert.match(await scope.innerText(), /仅选中字段/)
    assert.ok(!(await checkbox("name AI").isChecked()), "Selecting a scope must not erase a field-level exclusion")
    await batchAi("enableAi")
    const allowed = await savePreferences()
    assert.equal(allowed.aiScope.mode, "selected")
    assert.deepEqual(allowed.aiScope.excluded ?? [], [])
    assert.deepEqual(columns(allowed), restricted, "Re-enabling AI preserves custom restrictions")
    await manage()
    assert.ok(await checkbox("name AI").isChecked())
    assert.ok(await checkbox("id AI").isDisabled() && await checkbox("status AI").isDisabled())
    await batchAi("disableAi")
    const scoped = await savePreferences()
    assert.ok(!scoped.aiScope.tables.find(t => t.name === "records")?.columns.includes("name"))
    assert.deepEqual(columns(scoped), restricted)
    await manage()
    await scope.click()
    assert.ok(await selected.isChecked())
    assert.ok(!(await checkbox("name AI").isChecked()))
    assert.ok(await checkbox("id AI").isDisabled() && await checkbox("status AI").isDisabled())
}
