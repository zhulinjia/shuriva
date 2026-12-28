import assert from "node:assert/strict"

export default async function assistantEdit(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const { metadataPath } = await (await page.request.get(origin + "/test-info")).json()
    const catalog = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: "客户资料库", engine: "sqlite", config: { path: metadataPath } },
    })
    assert.ok(catalog.ok())
    const resource = origin + "/api/datasources/" + (await catalog.json()).id
    const { preferences } = await (await page.request.get(resource + "/schema")).json()
    const access = { version: 3, tables: [{ name: "customers", columns: ["customer_id", "name"].map(name => ({ name, allowAiValues: false, permissionOrigin: "auto" })) }] }
    const grant = await page.request.put(resource + "/metadata", { headers, data: { ...preferences, access } })
    assert.ok(grant.ok(), await grant.text())
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const heading = (name) => page.getByRole("heading", { name, exact: true })
    const cell = (name) => page.getByRole("cell", { name, exact: true })
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const requests = []
    const turns = []
    page.on("request", (req) => {
        if (req.url() === origin + "/api/assistant/turns") turns.push(req.postDataJSON())
        if (req.url().startsWith(origin + "/api/workspaces") && req.method() !== "GET") requests.push(req)
    })
    async function submit(label, path, method = "POST", expected = 200) {
        const [response] = await Promise.all([
            page.waitForResponse((r) => r.url() === origin + path && r.request().method() === method),
            button(label).click(),
        ])
        const result = await response.json()
        if (!response.ok()) assert.equal(response.status(), expected, "Unexpected response: " + result.code)
        else assert.ok(expected < 400)
        return result
    }

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await page.getByLabel("选择 客户资料库").check()
    await button("确认选择").click()
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("说明两库字段并分别展示记录和客户")
    const first = await submit("发送", "/api/assistant/turns")
    assert.equal(first.blocks.filter(({ kind }) => kind === "evidence").length, 2)
    await page.getByText("两张表都有 name 字段，分别展示。").waitFor()
    await cell("customer_id").waitFor()
    await page.getByText("已绑定 2 个数据源").waitFor()
    await cell("Alpha").waitFor()
    await cell("示例客户").waitFor()
    const endpoint = origin + "/api/workspaces/preview"
    assert.deepEqual(requests.map(request => request.url()), [endpoint, endpoint])
    const saved = await submit("保存工作台", "/api/workspaces")
    const path = "/api/workspaces/" + saved.id
    const read = async () => (await page.request.get(origin + path)).json()
    await button("保存工作台").waitFor({ state: "hidden" })
    await button("收起 AI").waitFor()
    await editor.fill("列出这些表")
    await submit("发送", "/api/assistant/turns")
    await button("选择 验收测试库 · records").click()
    await editor.fill("修改标题")
    const saving = page.waitForResponse((r) => r.url() === origin + path && r.request().method() === "PUT")
    void saving.catch(() => {})
    const edited = await submit("发送", "/api/assistant/turns")
    assert.ok(edited.blocks.some(block => block.kind === "draft"), JSON.stringify(edited.blocks))
    assert.equal(turns.at(-1).focus.tableName, "records")
    assert.equal(turns.at(-1).continuation, undefined)
    const updated = await (await saving).json()
    assert.equal(updated.id, saved.id)
    assert.equal(updated.revision, saved.revision + 1)
    assert.deepEqual(updated.document, { ...saved.document, title: "已修改的记录" })
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await heading("已修改的记录").waitFor()
    await cell("Alpha").waitFor()
    await cell("示例客户").waitFor()
    assert.equal(await editor.inputValue(), "")
    assert.equal(await button("保存修改").count(), 0)
    await editor.fill("另外创建客户目录")
    await page.getByLabel("生成模型", { exact: true }).selectOption("settings")
    await button("返回工作台").click()
    await button("AI 数据源 · 2").click()
    await button("添加数据源").click()
    const adding = page.getByRole("dialog", { name: "添加数据源" })
    await adding.getByRole("combobox", { name: "类型", exact: true }).selectOption("rest")
    await adding.getByLabel("数据源名称", { exact: true }).fill("保留接口草稿")
    await page.keyboard.press("Escape")
    await adding.getByRole("button", { name: "继续编辑" }).click()
    assert.equal(await adding.getByLabel("数据源名称", { exact: true }).inputValue(), "保留接口草稿")
    await page.keyboard.press("Escape")
    await adding.getByRole("button", { name: "放弃并关闭" }).click()
    await button("确认选择").click()
    assert.equal(await editor.inputValue(), "另外创建客户目录")
    const previousUrl = page.url()
    const before = requests.length
    await submit("发送", "/api/assistant/turns")
    assert.equal(turns.at(-1).continuation, undefined)
    const preview = page.getByRole("dialog", { name: "新工作台 · 客户目录" })
    await preview.waitFor()
    await preview.getByRole("cell", { name: "示例客户" }).waitFor()
    assert.deepEqual(requests.slice(before).map(request => request.url()), [endpoint])
    await button("返回原工作台").click()
    await heading("已修改的记录").waitFor()
    assert.equal(await editor.inputValue(), "另外创建客户目录")
    await submit("发送", "/api/assistant/turns")
    await preview.getByRole("cell", { name: "示例客户" }).waitFor()
    const afterSave = page.waitForResponse(response => response.url() === endpoint && response.request().headers()["x-shuriva-page-info"] !== "total")
    const second = await submit("另存为新工作台", "/api/workspaces")
    await preview.getByText("已另存为新工作台。").waitFor()
    assert.notEqual(second.id, saved.id)
    assert.equal(second.document.title, "客户目录")
    assert.equal(second.document.queries.length, 1)
    const previewRead = await afterSave
    assert.deepEqual(previewRead.request().postDataJSON().baseline, { id: second.id, revision: second.revision })
    await preview.getByRole("cell", { name: "示例客户" }).waitFor()
    const logRequest = previewRead.headers()["x-shuriva-log-request"]
    assert.ok(logRequest)
    const logs = async id => (await page.request.get(origin + "/api/workspaces/" + id + "/logs?id=" + logRequest)).json()
    assert.equal((await logs(second.id)).items[0]?.code, "preview")
    assert.equal((await logs(saved.id)).items.length, 0)
    await button("返回原工作台").click()
    await heading("已修改的记录").waitFor()
    assert.equal(await button("保存修改").count(), 0)
    assert.equal(page.url(), previousUrl)
    assert.deepEqual(await read(), updated)

    const external = await page.request.put(origin + path, {
        headers, data: { revision: updated.revision, document: { ...updated.document, title: "另一端保存的标题" } },
    })
    assert.ok(external.ok())
    await button("修改工作台标题").click()
    await page.getByRole("textbox", { name: "工作台标题", exact: true }).fill(saved.document.title)
    const conflict = await submit("应用标题", path, "PUT", 409)
    assert.equal(conflict.code, "workspace_revision_conflict")
    assert.equal(await button("读取当前版本").isEnabled(), true)
    assert.equal(await button("放弃修改").isDisabled(), true)
    assert.equal(await button("保存修改").isDisabled(), true)
    await button("读取当前版本").click()
    await button("读取当前版本").waitFor({ state: "hidden" })
    await heading(saved.document.title).waitFor()
    await button("保存修改").click()
    await button("继续检查草稿").click()
    const remote = await read()
    assert.equal(remote.document.title, "另一端保存的标题")
    await button("放弃修改").click()
    await heading("另一端保存的标题").waitFor()
    assert.equal(page.url(), previousUrl)
    const pageErrors = []
    page.on("pageerror", error => pageErrors.push(error.message))
    const [loaded] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + path && r.request().method() === "GET"),
        page.reload(),
    ])
    assert.ok(loaded.ok(), `Reload returned HTTP ${loaded.status()}`)
    assert.deepEqual(await loaded.json(), remote)
    await heading("另一端保存的标题").waitFor()
    await cell("Alpha").waitFor()
    await cell("示例客户").waitFor()
    // A lost response can leave the server with exactly the document the editor is trying to save.
    const latest = await read()
    const sameChange = await page.request.put(origin + path, {
        headers, data: { revision: latest.revision, document: updated.document },
    })
    assert.ok(sameChange.ok())
    await button("修改工作台标题").click()
    await page.getByRole("textbox", { name: "工作台标题", exact: true }).fill(updated.document.title)
    await submit("应用标题", path, "PUT", 409)
    await button("读取当前版本").click()
    await button("读取当前版本").waitFor({ state: "hidden" })
    await heading(updated.document.title).waitFor()
    assert.equal(await button("保存修改").count(), 0)
    assert.equal(await button("放弃修改").count(), 0)
    assert.equal(await button("修改工作台标题").isEnabled(), true)
    assert.deepEqual(await read(), await sameChange.json())
    assert.deepEqual(pageErrors, [])
    return { mixed: true, separate: true, conflict: true }
}
