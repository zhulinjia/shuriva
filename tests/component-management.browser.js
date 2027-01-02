import assert from "node:assert/strict"

async function prepare(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const base = { datasourceId: source.id, table: "records", fields: ["id", "name"], operation: { id: "data.query", version: 2 }, sql: "SELECT id, name FROM records ORDER BY id", identity: "id" }
    return post("/api/workspaces", {
        version: 3, title: "组件管理",
        queries: ["main", "number", "child"].map(id => ({ ...base, id })),
        components: [
            { id: "table", type: "table", title: "原列表", queryId: "main" },
            { id: "detail", type: "detail", title: "行资料", queryId: "main", rowFrom: { componentId: "table", keyField: "id" } },
            { id: "total", type: "count", title: "记录数", queryId: "number" },
            { id: "rows", type: "table", title: "子列表", queryId: "child",
                subview: { ownerId: "total", event: "inspect", mode: "drawer", title: "下钻记录" } },
        ],
    })
}

export default async function componentManagement(page, origin) {
    const saved = await prepare(page, origin)
    const url = origin + "/api/workspaces/" + saved.id
    const button = name => page.getByRole("button", { name, exact: true })
    const region = name => page.getByRole("region", { name, exact: true })
    const layout = page.getByRole("dialog", { name: /调整布局/ })
    const edit = async (title, action) => {
        await button("管理组件 " + title).click()
        if (title === "原列表") {
            await page.getByRole("menu").waitFor()
            assert.equal(await page.getByRole("menuitem", { name: "应用业务规则" }).count(), 0)
        }
        await page.getByRole("menuitem", { name: action, exact: true }).click()
        await page.getByRole("menu").waitFor({ state: "hidden" })
    }
    const commit = async (act = () => button("应用布局").click()) => {
        const write = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await act()
        const response = await write
        assert.ok(response.ok(), await response.text())
        await layout.waitFor({ state: "hidden" })
        await page.getByText("已自动保存", { exact: true }).waitFor()
        return (await response.json()).document
    }
    const turns = []
    const reads = []
    page.on("request", req => {
        if (req.url() === origin + "/api/assistant/turns") turns.push(req.postDataJSON())
        if (req.url() === url + "/query") reads.push(req.postDataJSON().componentId)
    })
    await page.goto(origin + "/community?workspace=" + saved.id)
    await button("交给 AI 修改：原列表").click()
    await page.getByText("本轮关注「原列表」").waitFor()
    await button("取消选中").click()
    await button("查看详情：1").click()
    await button("交给 AI 修改：行资料").click()
    await page.getByText("本轮关注「行资料」").waitFor()
    await button("查看明细").click()
    await button("交给 AI 修改：子列表").click()
    await page.getByText("本轮关注「子列表」").waitFor()
    await button("仅限此组件").click()
    await page.getByLabel("描述工作台需求").fill("改名为指定明细")
    const renamed = await commit(() => button("发送").click())
    assert.equal(turns[0].editor.targetComponentId, "rows")
    assert.equal(turns[0].editor.recent, undefined)
    assert.equal(turns[0].continuation?.objectRef, undefined)
    assert.equal(renamed.components[3].title, "指定明细")
    assert.deepEqual(renamed.components.slice(0, 3), saved.document.components.slice(0, 3))
    assert.deepEqual(renamed.queries, saved.document.queries)
    await button("调整布局").click()
    await edit("指定明细", "隐藏组件")
    assert.equal(await layout.getByRole("button", { name: "添加指标" }).count(), 0)
    await edit("原列表", "隐藏组件")
    await layout.getByLabel("原列表权重").fill("2")
    const hidden = await commit()
    assert.deepEqual(hidden.components[0].layout, { hidden: true })
    assert.equal(hidden.layout.children.find(c => c.componentId === hidden.components[0].id).weight, 2)
    assert.equal(await region("原列表").count(), 0)
    assert.equal(await button("查看明细").count(), 0)
    reads.length = 0
    await page.reload()
    await region("记录数").getByText("3", { exact: true }).waitFor()
    assert.ok(reads.length && reads.every(id => id === "total"))
    await button("调整布局").click()
    await edit("原列表", "显示组件")
    await edit("原列表", "复制组件")
    await edit("原列表 副本", "重命名")
    await layout.getByLabel("组件名称").fill("复制列表")
    await button("确定").click()
    const duplicated = await commit(() => edit("复制列表", "应用并交给 AI"))
    const copy = duplicated.components.find(item => item.title === "复制列表")
    assert.notEqual(copy.queryId, "main")
    assert.ok(duplicated.components.some(item => item.rowFrom?.componentId === copy.id))
    // Reselecting a component after a reload retains the explicit restriction.
    await page.getByText("仅限「复制列表」", { exact: true }).waitFor()
    await button("解除限制").click()
    await page.getByText("本轮关注「复制列表」").waitFor()
    await button("调整布局").click()
    await edit("复制列表", "删除组件")
    await edit("指定明细", "显示组件")
    const restored = await commit()
    assert.deepEqual(restored.queries, saved.document.queries)
    assert.equal(restored.components.length, 4)
    assert.equal(await button("取消选中").count(), 0)
    await region("原列表").getByRole("cell", { name: "Alpha" }).waitFor()
    await button("查看明细").click()
    await region("指定明细").getByRole("cell", { name: "Alpha" }).waitFor()
}
