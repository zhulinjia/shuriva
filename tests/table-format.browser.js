import assert from "node:assert/strict"

export default async function tableFormat(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const response = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "格式验收",
            queries: [{
                id: "q",
                datasourceId: source.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records",
                identity: "id",
            }],
            components: [{ id: "list", type: "table", title: "记录列表", queryId: "q", columns: [
                { field: "status", dictionary: [{ value: "new", label: "待处理", color: "red" }],
                    rules: [{ when: [{ operator: "eq", value: "new" }], color: "red", scope: "row" }] },
            ] }],
        },
    })
    assert.equal(response.status(), 201, await response.text())
    const { id } = await response.json()
    await page.goto(origin + "/community?workspace=" + id)
    const button = (name) => page.getByRole("button", { name, exact: true })
    const alpha = page.getByRole("row").filter({ hasText: "Alpha" })
    await alpha.getByText("待处理").waitFor()
    assert.match(await alpha.getAttribute("class"), /red-50/)
    await button("列设置").click()
    await page.getByRole("checkbox", { name: "显示列 status" }).click()
    await button("完成").click()
    await alpha.getByText("待处理").waitFor({ state: "detached" })
    assert.match(await alpha.getAttribute("class"), /red-50/)
    await button("列设置").click()
    await button("设置列 id").click()
    await page.getByText("表头与格式", { exact: true }).click()
    await page.getByLabel("显示格式", { exact: true }).selectOption("currency")
    await page.getByLabel("显示单位", { exact: true }).selectOption("cents")
    await page.getByLabel("显示格式", { exact: true }).selectOption("percent")
    assert.equal(await page.getByLabel("显示单位").inputValue(), "unit")
    assert.equal(await page.getByLabel("显示单位").locator("option[value=cents]").count(), 0)
    await page.getByLabel("显示格式", { exact: true }).selectOption("currency")
    await page.getByLabel("显示单位", { exact: true }).selectOption("cents")
    const pending = page.waitForResponse((r) => r.request().method() === "PUT")
    await button("保存列格式到工作台").click()
    const saved = await pending
    assert.equal(saved.status(), 200, await saved.text())
    await button("完成").click()
    await alpha.getByText(/0\.01/).waitFor()
    await page.reload()
    await alpha.getByText(/0\.01/).waitFor()
    assert.equal(await page.getByRole("columnheader", { name: "status" }).count(), 0)

    const grouped = await page.request.post(origin + "/api/workspaces", { headers, data: {
        version: 2, title: "统计格式验收",
        queries: [{
            id: "q",
            datasourceId: source.id,
            table: "records",
            fields: ["volume"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT COUNT(id) AS volume FROM records",
            annotations: { measures: [{ field: "id", fn: "count", as: "volume" }] },
        }],
        components: [{ id: "counts", type: "table", title: "总数", queryId: "q" }],
    } })
    assert.equal(grouped.status(), 201, await grouped.text())
    const initial = await grouped.json()
    await page.goto(origin + "/community?workspace=" + initial.id)
    await button("列设置").click()
    await button("设置列 volume").click()
    await page.getByText("表头与格式", { exact: true }).click()
    const format = page.getByLabel("显示格式", { exact: true })
    assert.equal(await format.locator("option[value=currency],option[value=percent],option[value=date]").count(), 0)
    await format.selectOption("number")
    assert.deepEqual(await page.getByLabel("显示单位").locator("option").allTextContents(), ["原单位"])
    await page.getByLabel("小数位").selectOption("0")
    const saveCount = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/" + initial.id))
    await button("保存列格式到工作台").click()
    const updated = await saveCount
    assert.equal(updated.status(), 200, await updated.text())
    assert.deepEqual((await updated.json()).document.queries, initial.document.queries)
}
