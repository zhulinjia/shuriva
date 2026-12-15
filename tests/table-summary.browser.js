import assert from "node:assert/strict"

// The test fixture contains three rows, two per page, so selected, page and full totals must differ.
export default async function tableSummary(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const saved = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "范围统计",
            queries: [{
                id: "records", datasourceId: source.id, table: "records", fields: ["id", "name", "status"],
                limit: 2, orderBy: { field: "id", direction: "asc" },
            }],
            components: [{
                id: "list", type: "table", title: "记录列表", queryId: "records", columns: [
                    { field: "id", label: "编号", format: "number", precision: 2 },
                    { field: "name", label: "姓名" }, { field: "status", label: "状态" },
                ],
            }],
        },
    })
    assert.equal(saved.status(), 201, await saved.text())
    const { id } = await saved.json()
    const endpoint = origin + "/api/workspaces/" + id + "/query"
    const errors = []
    const writes = []
    const summaries = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url().endsWith("/api/assistant/turns") || request.method() === "PUT") writes.push(request.url())
        if (request.url() === endpoint) {
            const spec = request.postDataJSON().params?.table?.summary
            if (spec) summaries.push(spec)
        }
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const cell = (name) => page.getByRole("cell", { name, exact: true })
    const bar = page.getByRole("region", { name: "表格汇总", exact: true })
    const total = (text) => bar.getByText(text, { exact: true }).waitFor()
    const scope = bar.getByLabel("汇总范围")
    const fn = bar.getByLabel("汇总方式")
    const field = bar.getByLabel("汇总字段")
    const group = bar.getByLabel("汇总分组")
    await page.goto(origin + "/community?workspace=" + id)
    await cell("Beta").waitFor()
    await button("汇总").click()
    await total("2")
    await fn.selectOption("sum")
    await field.selectOption("id")
    await total("3.00")
    await fn.selectOption("avg")
    await total("1.50")
    await field.selectOption("name")
    await bar.getByRole("alert").waitFor()
    await field.selectOption("id")
    await scope.selectOption("selected")
    await bar.getByText(/请先点击/).waitFor()
    await button("选择行").click()
    await page.getByRole("checkbox", { name: "选择第 2 行" }).click()
    await total("2.00")
    await fn.selectOption("count")
    await total("1")
    assert.deepEqual(summaries, [])
    await page.route(endpoint, (route) => route.fulfill({ status: 503, json: { error: "测试用汇总暂时不可用" } }), { times: 1 })
    await scope.selectOption("all")
    await bar.getByRole("alert").waitFor()
    assert.ok(await cell("Beta").isVisible())
    await button("重试汇总").click()
    await total("3")
    await fn.selectOption("sum")
    await field.selectOption("id")
    await total("6.00")
    await fn.selectOption("min")
    await total("1.00")
    await fn.selectOption("max")
    await total("3.00")
    await fn.selectOption("distinct")
    await field.selectOption("status")
    await total("2")
    await fn.selectOption("count")
    await group.selectOption("status")
    await button("筛选此组 new").waitFor()
    assert.deepEqual(summaries.at(-1), { fn: "count", groupBy: "status" })
    await bar.getByRole("listitem").filter({ hasText: "new" }).getByText("2", { exact: true }).waitFor()
    const drill = page.waitForRequest((r) => r.url() === endpoint && !!r.postDataJSON().params?.table?.where)
    await button("筛选此组 new").click()
    assert.deepEqual((await drill).postDataJSON().params.table.where.groups[0].rules[0],
        { field: "status", operator: "eq", exact: true, values: ["new"] })
    await cell("Gamma").waitFor()
    assert.equal(await cell("Beta").count(), 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
