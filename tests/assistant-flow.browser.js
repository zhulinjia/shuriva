import assert from "node:assert/strict"

// Production client and local SQLite, with the loopback model from browser-fixture.
export default async function assistantFlow(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const endpoint = origin + "/api/assistant/turns"
    const workspaces = origin + "/api/workspaces"
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库", { exact: true }).check()
    await button("确认选择").click()

    async function generate(mode, message) {
        const create = mode === "create"
        const input = page.getByRole("textbox", { name: create ? "描述你想完成的业务任务" : "描述工作台需求", exact: true })
        await input.fill(message)
        const reads = []
        const record = request => {
            if (request.url() === workspaces + "/preview" && request.headers()["x-shuriva-page-info"] !== "total")
                reads.push(request)
        }
        page.on("request", record)
        const response = page.waitForResponse(endpoint)
        const start = performance.now()
        const elapsed = () => Math.round(performance.now() - start)
        const feedback = Promise.race([page.locator("[data-assistant-stage]").first().waitFor(), response]).then(elapsed)
        await input.press("Enter")
        const turn = await response
        const body = await turn.json()
        const received = elapsed()
        const draft = body.blocks?.find(block => block.kind === "draft")
        assert.equal(draft?.mode, mode)
        await page.getByRole("heading", { name: draft.document.title, exact: true }).first().waitFor()
        const preview = elapsed()
        await page.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
        const usable = elapsed()
        page.off("request", record)
        if (process.env.SHURIVA_BROWSER_TIMING === "1") {
            const diagnostic = await page.request.get(endpoint + "/" + body.requestId + "/diagnostics?traceId=" + body.traceId)
            assert.ok(diagnostic.ok())
            const { stages, elapsedMs } = await diagnostic.json()
            const query = reads.map(request => Math.round(request.timing().responseEnd))
            const editor = create ? await page.evaluate(() => performance.getEntriesByType("resource")
                .filter(entry => new URL(entry.name).pathname.includes("/workspace-editor-"))
                .map(entry => Math.round(entry.duration))) : []
            console.log("assistant-flow-ms", JSON.stringify({ mode, feedback: await feedback, received, preview, usable,
                editor, query, elapsedMs, stages }))
        }
        return { input: turn.request().postDataJSON(), document: draft.document }
    }

    const created = await generate("create", "创建记录列表工作台")
    const saved = page.waitForResponse(r => r.url() === workspaces && r.request().method() === "POST")
    await button("保存工作台").click()
    const workspace = await (await saved).json()
    assert.deepEqual(workspace.document, created.document)
    await button("收起 AI").waitFor()
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    await page.getByText("已生成草稿并保存为工作台。", { exact: true }).waitFor()
    const updated = page.waitForResponse(r => r.url() === workspaces + "/" + workspace.id && r.request().method() === "PUT")
    const edited = await generate("edit", "修改标题")
    assert.equal(edited.input.conversationId, created.input.conversationId)
    assert.deepEqual(edited.document, { ...created.document, title: "已修改的记录" })
    assert.deepEqual((await (await updated).json()).document, edited.document)
    await page.getByText("修改已保存。", { exact: true }).waitFor()
    assert.equal(await page.getByText("已生成工作台草稿，尚未保存。", { exact: true }).count(), 0)
}
