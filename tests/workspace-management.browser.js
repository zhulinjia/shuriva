import assert from "node:assert/strict"

async function createWorkspace(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const created = await page.request.post(origin + "/api/workspaces", { headers, data: {
        version: 3, title: "记录明细",
        queries: [{
            id: "records",
            datasourceId: source.id,
            table: "records",
            fields: ["id", "name"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name FROM records",
            identity: "id",
        }],
        components: [{ id: "table", type: "table", title: "记录", queryId: "records" }],
    } })
    assert.ok(created.ok())
    return created.json()
}

async function duplicateAfterLostResponse(page, endpoint, choose) {
    await choose("记录明细", "创建副本")
    const dialog = page.getByRole("dialog")
    const name = dialog.getByLabel("副本名称")
    assert.equal(await name.inputValue(), "记录明细 副本")
    await name.fill("明细备份")
    const keys = []
    await page.route(endpoint, async route => {
        keys.push(route.request().headers()["idempotency-key"])
        if (keys.length > 1) return route.continue()
        const response = await route.fetch()
        assert.ok(response.ok())
        await route.abort()
    })
    const save = dialog.getByRole("button", { name: "创建副本", exact: true })
    await save.click()
    await dialog.getByRole("alert").waitFor()
    assert.equal(await name.inputValue(), "明细备份")
    await save.click()
    await dialog.waitFor({ state: "hidden" })
    assert.ok(keys[0])
    assert.deepEqual(keys, [keys[0], keys[0]])
    await page.unroute(endpoint)
}

async function trashWhileOpen(page, workspace, choose, confirm) {
    const [editor] = await Promise.all([
        page.waitForEvent("popup"),
        page.evaluate(id => { window.open("/community?workspace=" + id, "_blank") }, workspace.id),
    ])
    try {
        const record = editor.getByRole("cell", { name: "Alpha", exact: true })
        await record.waitFor()
        await choose("明细备份", "移至回收站")
        await confirm("移至回收站")
        await editor.getByRole("alert").getByRole("button", { name: "返回工作台列表", exact: true }).waitFor()
        assert.equal(await record.count(), 0)
    } finally {
        await editor.close()
    }
}

export default async function workspaceManagement(page, origin) {
    const original = await createWorkspace(page, origin)
    const main = page.getByRole("main")
    const dialog = page.getByRole("dialog")
    const button = name => main.getByRole("button", { name, exact: true })
    const confirm = name => dialog.getByRole("button", { name, exact: true }).click()
    const recent = page.getByRole("list", { name: "最近修改的工作台" })
    const manage = title => button("管理工作台 " + title)
    const choose = async (title, item) => {
        await manage(title).click()
        await page.getByRole("menuitem", { name: item, exact: true }).click()
    }
    const list = async (path = "") => (await page.request.get(origin + "/api/workspaces" + path)).json()
    await page.setViewportSize({ width: 320, height: 568 })
    await page.goto(origin + "/community")
    const catalog = main.getByRole("list", { name: "工作台列表" })
    const firstTop = (await catalog.boundingBox()).y
    await button("收藏 记录明细").click()
    await button("取消收藏 记录明细").waitFor()
    await main.getByText("已收藏。", { exact: true }).waitFor()
    assert.equal((await catalog.boundingBox()).y, firstTop, "favorite feedback must not move the cards on a narrow screen")
    await page.setViewportSize({ width: 1440, height: 900 })
    await choose("记录明细", "设置分组")
    await dialog.getByLabel("分组名称").fill("  运营分析  ")
    await confirm("保存分组")
    await main.getByRole("listitem").getByText("运营分析", { exact: true }).waitFor()
    await duplicateAfterLostResponse(page, origin + "/api/workspaces/" + original.id + "/duplicate", choose)
    await manage("明细备份").waitFor()
    assert.equal((await list()).length, 2)
    await button("已收藏").click()
    assert.equal(await manage("明细备份").count(), 0)
    await button("全部").click()
    await main.getByLabel("按分组筛选").selectOption({ label: "运营分析" })
    assert.equal(await manage("明细备份").count(), 0)
    await main.getByLabel("搜索工作台").fill("其他")
    await main.getByText("没有找到工作台").waitFor()
    await button("全部").click()
    await recent.getByText("明细备份").waitFor()
    await trashWhileOpen(page, (await list()).find(row => row.title === "明细备份"), choose, confirm)
    await recent.getByText("明细备份").waitFor({ state: "hidden" })
    await button("回收站").click()
    await manage("明细备份").waitFor()
    assert.equal(await button("明细备份").count(), 0)
    await choose("明细备份", "恢复工作台")
    await recent.getByText("明细备份").waitFor()
    await main.getByText("回收站为空").waitFor()
    await button("全部").click()
    await page.setViewportSize({ width: 375, height: 620 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await choose("明细备份", "移至回收站")
    await confirm("移至回收站")
    await button("回收站").click()
    await choose("明细备份", "永久删除")
    await confirm("取消")
    assert.equal((await list("/trash")).length, 1)
    await choose("明细备份", "永久删除")
    await confirm("确认永久删除")
    await dialog.waitFor({ state: "hidden" })
    await main.getByText("回收站为空").waitFor()
    assert.deepEqual(await list("/trash"), [])
    await button("全部").click()
    await catalog.getByText("1 个组件", { exact: true }).click()
    await main.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    await button("返回工作台列表").click()
    await button("记录明细").press("Enter")
    await main.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    const [untouched] = await list()
    assert.equal(untouched.id, original.id)
    assert.equal(untouched.revision, original.revision)
    assert.equal(untouched.group, "运营分析")
    assert.equal(untouched.favorite, true)
}
