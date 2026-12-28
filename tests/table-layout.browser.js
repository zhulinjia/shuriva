import assert from "node:assert/strict"

// Isolated SQLite fixture, no generation and no operating on an existing workspace.
export default async function tableLayout(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const fields = ["id", "name", "status"]
    const columns = [
        { field: "id", label: "编号", width: 120, pin: "left" },
        { field: "name", label: "客户姓名", width: 400, group: "基本信息" },
        { field: "status", label: "当前状态", width: 300, group: "基本信息" },
    ]
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "布局验收",
            queries: [{ id: "records", datasourceId: source.id, table: "records", fields, operation: { id: "data.query", version: 2 }, identity: "id",
                sql: "SELECT id, name, status FROM records ORDER BY id" }],
            components: [{ id: "list", type: "table", title: "记录表", queryId: "records", columns }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const errors = []
    const writes = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url().endsWith("/api/assistant/turns") || request.method() === "PUT") writes.push(request.url())
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const heading = (name) => page.getByRole("columnheader", { name, exact: true })
    const sheet = page.getByRole("dialog", { name: "列设置" })
    const open = async () => { await button("列设置").click(); await sheet.waitFor() }
    const close = async () => { await sheet.getByRole("button", { name: "完成", exact: true }).click(); await sheet.waitFor({ state: "hidden" }) }
    await page.setViewportSize({ width: 1180, height: 740 })
    await page.goto(origin + "/community?workspace=" + id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.equal(await heading("基本信息").getAttribute("colspan"), "2")
    const handle = page.getByRole("separator", { name: "调整列宽 编号" })
    await handle.press("ArrowRight")
    assert.equal(await handle.getAttribute("aria-valuenow"), "132")
    await button("客户姓名").dragTo(button("当前状态"))
    assert.ok(await heading("当前状态").evaluate((el) => el.nextElementSibling?.textContent.includes("客户姓名")))
    const scope = page.getByLabel("搜索范围")
    await scope.selectOption("status")
    const search = page.getByRole("searchbox", { name: "搜索表格" })
    await search.fill("done")
    await search.press("Enter")
    await page.getByRole("cell", { name: "Alpha" }).waitFor({ state: "hidden" })
    await page.getByRole("cell", { name: "Beta" }).waitFor()
    await open()
    await button("紧凑").click()
    await button("设置列 客户姓名").click()
    await sheet.getByLabel("客户姓名固定位置").selectOption("right")
    await sheet.getByLabel("客户姓名对齐方式").selectOption("center")
    await sheet.getByRole("checkbox", { name: "显示列 当前状态" }).click()
    await close()
    assert.equal(await heading("当前状态").count(), 0)
    assert.equal(await scope.locator("option[value=status]").count(), 0)
    await button("移除 当前状态 搜索 done").click()
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.equal(await heading("客户姓名").evaluate((el) => getComputedStyle(el).textAlign), "center")
    const prefs = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("shuriva.table.layout.")))
    assert.equal(prefs.length, 2)
    assert.doesNotMatch(JSON.stringify(prefs), /Alpha|records|客户姓名|当前状态|status|name/)
    await page.reload()
    await heading("客户姓名").waitFor()
    assert.equal(await heading("当前状态").count(), 0)
    await page.setViewportSize({ width: 390, height: 740 })
    await open()
    assert.equal(await button("紧凑").getAttribute("aria-pressed"), "true")
    await button("恢复默认").click()
    assert.equal(await button("设为默认布局").isDisabled(), true)
    await close()
    await heading("当前状态").waitFor()
    assert.equal(await handle.getAttribute("aria-valuenow"), "120")
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.deepEqual(writes, [])
    await open()
    await sheet.getByRole("checkbox", { name: "显示列 当前状态" }).click()
    const savedLayout = page.waitForResponse((r) => r.request().method() === "PUT")
    await button("设为默认布局").click()
    const savedResponse = await savedLayout
    assert.equal(savedResponse.status(), 200, await savedResponse.text())
    const updated = await savedResponse.json()
    assert.equal(updated.document.components[0].columns.find((c) => c.field === "status").hidden, true)
    await button("撤销").click()
    await heading("当前状态").waitFor()
    await page.reload()
    await heading("当前状态").waitFor()
    await button("重做").click()
    await heading("当前状态").waitFor({ state: "hidden" })
    await heading("客户姓名").waitFor()
    assert.deepEqual(errors, [])
}
