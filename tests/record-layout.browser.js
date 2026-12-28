import assert from "node:assert/strict"

export default async function recordLayout(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (url, data) => {
        const result = await page.request.post(origin + "/api" + url, { headers, data })
        assert.ok(result.ok(), await result.text())
        return result.json()
    }
    await post("/auth/login", { username: "admin", password: "shuriva" })
    const [db] = await (await page.request.get(origin + "/api/datasources")).json()
    const saved = await post("/workspaces", {
        version: 2, title: "名单", queries: [{
            id: "q", datasourceId: db.id, table: "records", fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 }, sql: "SELECT id, name, status FROM records ORDER BY id", identity: "id",
        }],
        components: [{
            type: "table", id: "t", title: "客户", queryId: "q",
            columns: [{ field: "name", label: "姓名" }, { field: "status", format: "badge", group: "状态" }],
            form: { operations: ["update"], keyField: "id", updateEntry: "row", fields: [{ field: "status" }] },
        }],
    })
    const url = origin + "/api/workspaces/" + saved.id
    const errors = []
    const unexpected = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (/\/api\/(database|assistant)\//.test(request.url())) unexpected.push(request.url())
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const setup = page.getByRole("dialog", { name: "调整记录展示" })
    const select = (name, value) => setup.getByRole("combobox", { name, exact: true }).selectOption(value)
    const layout = page.getByRole("dialog", { name: /调整布局/ })
    const group = setup.getByRole("checkbox", { name: "自定义信息分组" })
    async function open() {
        await button("调整布局").click()
        await button("管理组件 客户").click()
        await page.getByRole("menuitem", { name: "调整记录展示" }).click()
        await setup.waitFor()
    }
    async function commit() {
        await button("应用到布局").click()
        await setup.waitFor({ state: "hidden" })
        const response = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await button("应用布局").click()
        const result = await response
        assert.ok(result.ok(), await result.text())
        await layout.waitFor({ state: "hidden" })
        await page.getByText("已自动保存", { exact: true }).waitFor()
        const { document } = await result.json()
        const { recordView, ...table } = document.components[0]
        assert.deepEqual(document.queries, saved.document.queries)
        assert.deepEqual(table, saved.document.components[0])
        return recordView
    }
    await page.goto(origin + "/community?workspace=" + saved.id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    // A slow first load must stay modal and remain cancellable without reopening on arrival.
    const release = Promise.withResolvers()
    const loaded = page.waitForResponse("**/record-layout-setup-*.js")
    await page.route("**/record-layout-setup-*.js", async route => {
        await release.promise
        await route.continue()
    }, { times: 1 })
    await button("调整布局").click()
    await button("管理组件 客户").click()
    await page.getByRole("menuitem", { name: "调整记录展示" }).click()
    const loading = page.getByRole("dialog", { name: "正在打开设置…" })
    try {
        await loading.waitFor()
        assert.equal(await button("管理组件 客户").count(), 0)
        await page.keyboard.press("Escape")
        await loading.waitFor({ state: "hidden" })
    } finally { release.resolve() }
    await (await loaded).finished()
    assert.equal(await setup.count(), 0)
    await button("管理组件 客户").click()
    await page.getByRole("menuitem", { name: "调整记录展示" }).click()
    await setup.waitFor()
    await select("展示方式", "cards")
    await select("主标题", "name")
    await select("添加重点字段", "status")
    await select("添加重点字段", "id")
    await button("上移id").click()
    await button("移除status").click()
    await group.check()
    await setup.getByText(/单条编辑无法预填/).waitFor()
    await button("添加分组").click()
    await button("应用到布局").click()
    await setup.getByRole("alert").waitFor()
    await setup.getByLabel("分组 1 名称").fill("跟进信息")
    await select("分组 1 列数", "3")
    await select("分组 1 添加字段", "status")
    assert.equal(await setup.getByText(/单条编辑无法预填/).count(), 0)
    await page.setViewportSize({ width: 390, height: 800 })
    assert.ok(await setup.evaluate(el => el.scrollWidth <= el.clientWidth))
    const cards = await commit()
    assert.deepEqual(cards, { kind: "cards", titleField: "name", emphasis: ["id"],
        sections: [{ title: "跟进信息", columns: 3, fields: ["status"] }] })
    await page.setViewportSize({ width: 1366, height: 830 })
    await page.reload()
    const card = page.locator("[data-record-view=cards] article").first()
    await card.getByText("Alpha", { exact: true }).waitFor()
    await card.getByText("跟进信息", { exact: true }).waitFor()
    assert.ok(await card.getByRole("button", { name: "编辑此条记录" }).isEnabled())
    await button("切换为表格").click()
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    await open()
    assert.equal(await setup.getByLabel("分组 1 名称").inputValue(), "跟进信息")
    await select("展示方式", "list")
    await button("移除分组 1").click()
    await button("移除id").click()
    await select("副标题", "id")
    await select("状态", "status")
    assert.deepEqual(await commit(), {
        kind: "list", titleField: "name", subtitleField: "id", statusField: "status", sections: [],
    })
    await page.locator("[data-record-view=list] article").first().getByText("Alpha", { exact: true }).waitFor()
    await open()
    await select("展示方式", "table")
    await setup.getByText(/应用后将清除/).waitFor()
    assert.equal(await commit(), undefined)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
}
