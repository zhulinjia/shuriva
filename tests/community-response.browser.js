import { draftReply } from "./fixtures/browser-assistant-reply.js"
import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"
import assert from "node:assert/strict"

export default async function communityResponse(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const malformed = (route) => route.fulfill({ json: {} })
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("**/api/auth/session", malformed)
    await page.goto(origin)
    await page.getByRole("heading", { name: "无法连接 Shuriva 服务" }).waitFor()
    await page.unroute("**/api/auth/session", malformed)
    await button("重试").click()
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    // The first-run guide and the settings page share one cached provider directory.
    // Intercept the first read so both views exercise their no-data error state.
    await page.route("**/api/settings/ai/providers", malformed)
    await button("登录").click()
    await page.getByRole("heading", { name: "我的工作台" }).waitFor()
    await button("重试读取模型").waitFor()
    await button("模型服务").click()
    await page.getByText("服务端返回了无效的模型提供商目录。").waitFor()
    await page.unroute("**/api/settings/ai/providers", malformed)
    await button("重新读取").click()
    await button("编辑 自定义（OpenAI 兼容） 配置").click()
    await page.getByLabel("API 模型 ID", { exact: true }).first().waitFor()

    await page.route("**/api/datasources/*/schema", malformed)
    await button("数据源").click()
    await button("查看结构").click()
    await page.getByText("读取结构失败，请检查数据源连接和读取权限。", { exact: false }).waitFor()
    await page.unroute("**/api/datasources/*/schema", malformed)
    await button("重试").click()
    await page.getByRole("tab", { name: "表关系" }).click()
    await button("添加关系").waitFor()

    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const document = {
        version: 3, title: "协议错误恢复测试",
        queries: [{
            id: "q",
            datasourceId: source.id,
            table: "records",
            fields: ["name"],
            limit: 1,
            operation: { id: "data.query", version: 2 },
            sql: "SELECT name FROM records",
        }],
        components: [{ id: "t", type: "table", title: "记录列表", queryId: "q" }],
    }
    await openWorkspaceCreation(page)
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("列出业务记录")
    await button("选择数据源").click()
    await page.getByLabel("选择 " + source.name).check()
    await button("确认选择").click()
    const generations = []
    await page.route("**/api/assistant/turns", (route) => {
        const input = route.request().postDataJSON()
        generations.push(input)
        const reply = draftReply(route, input.editor ? { ...document, title: "修改后的工作台" } : document)
        if (input.editor) reply.blocks.push({ kind: "text", refs: [], text: "已保存新的标题。" })
        return route.fulfill({ json: reply })
    })
    await button("发送").click()
    const checkSaveErrors = async (url, action, codes, firstAction = action) => {
        for (const [index, code] of codes.entries()) {
            const error = "保存返回 " + code
            const status = code === "workspace_deleted" ? 404 : 409
            await page.route(url, (route) => route.fulfill({ status, json: { code, error } }), { times: 1 })
            await button(index === 0 ? firstAction : action).click()
            await page.getByRole("alert").filter({ hasText: error }).waitFor()
            assert.equal(await button("读取当前版本").count(), 0)
            assert.equal(await button(action).isEnabled(), true)
        }
    }
    const operationKeys = []
    page.on("request", (request) => {
        if (request.url() === origin + "/api/workspaces" && request.method() === "POST") {
            operationKeys.push(request.headers()["idempotency-key"])
        }
    })
    await checkSaveErrors("**/api/workspaces", "保存工作台", ["idempotency_conflict", "creation_removed", "receipt_expired"])
    assert.equal(operationKeys.length, 3)
    assert.ok(operationKeys[1] && operationKeys[2])
    assert.notEqual(operationKeys[1], operationKeys[2], "Only an explicit submit after a confirmed deletion starts a new creation")
    // The server committed the resource, but the proxy replaced its successful response.
    const loseResult = async (route) => {
        const response = await route.fetch()
        assert.equal(response.status(), 201)
        await malformed(route)
    }
    await page.route("**/api/workspaces", loseResult)
    await button("保存工作台").click()
    const uncertain = page.getByText(/首次保存结果尚未确认/)
    await uncertain.waitFor()
    await page.unroute("**/api/workspaces", loseResult)
    // A definitive refusal of a retry does not resolve an earlier missing receipt.
    await page.route("**/api/workspaces", route => route.fulfill({ status: 400, json: {
        code: "workspace_invalid_query", error: "请核实查询。",
    } }), { times: 1 })
    const refused = page.waitForResponse(response => response.url() === origin + "/api/workspaces" && response.status() === 400)
    await button("保存工作台").click()
    await refused
    await uncertain.waitFor()
    assert.ok(await page.getByLabel("描述工作台需求", { exact: true }).isEnabled())
    await page.getByText(/当前仅可对话/).waitFor()
    await button("保存工作台").click()
    await page.waitForURL((url) => url.searchParams.has("workspace") && url.searchParams.get("workspace") !== "new")
    await button("收起 AI").waitFor()
    assert.deepEqual(operationKeys.slice(3), Array(3).fill(operationKeys[2]), "Unknown outcomes must retain their operation key")
    const catalog = await (await page.request.get(origin + "/api/workspaces")).json()
    assert.ok(catalog.every((item) => !("document" in item)))
    const stored = catalog.filter((item) => item.title === document.title)
    assert.equal(stored.length, 1)
    const { metadataPath } = await (await page.request.get(origin + "/test-info")).json()
    const additional = await page.request.post(origin + "/api/datasources", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { engine: "sqlite", name: "编辑备选库", config: { path: metadataPath } },
    })
    assert.equal(additional.status(), 201)
    await page.route("**/api/workspaces/" + stored[0].id, malformed)
    await page.reload()
    await page.getByText("工作台不存在、版本不受支持或读取失败。").waitFor()
    await page.unroute("**/api/workspaces/" + stored[0].id, malformed)
    await button("重试").click()
    await page.getByRole("heading", { name: "记录列表" }).waitFor()
    await button("展开 AI").click()
    await button("交给 AI 修改：记录列表").click()
    await button("仅限此组件").click()
    await button("AI 数据源 · 1").click()
    await page.getByLabel("选择 编辑备选库").check()
    await page.getByLabel("选择 " + source.name).uncheck()
    await button("确认选择").click()
    await page.getByLabel("描述工作台需求").fill("修改标题")
    // The original selection must travel with the unsent instruction before the first turn.
    await button("返回工作台列表").click()
    await page.locator("#main-content").getByRole("button", { name: document.title, exact: true }).click()
    await button("展开 AI").click()
    await button("解除限制").waitFor()
    assert.equal(await page.getByLabel("描述工作台需求").inputValue(), "修改标题")
    await button("发送").click()
    await page.getByRole("alert").filter({ hasText: "当前仅可对话，未应用返回的操作" }).waitFor()
    assert.equal(generations.length, 2)
    assert.equal(generations[1].consultation, true)
    assert.equal(generations[1].editor, undefined)
    assert.equal(generations[1].focus, undefined)
    assert.ok(!generations[1].datasourceIds.includes(source.id))
    await button("解除限制").click()
    await button("取消选中").click()
    await page.getByText(/未选齐工作台数据源，本轮仅可独立查询/).waitFor()
    // Simulate an invalid edit reply to an independent query. It must never reach autosave.
    const edits = []
    page.on("request", request => {
        if (request.method() === "PUT" && request.url() === origin + "/api/workspaces/" + stored[0].id) edits.push(request)
    })
    const instruction = page.getByLabel("描述工作台需求")
    await instruction.fill("查看备选库")
    await button("发送").click()
    await page.getByRole("alert").filter({ hasText: "本轮仅可独立查询，未应用返回的修改" }).waitFor()
    assert.equal(generations.length, 3)
    assert.ok(!generations[2].datasourceIds.includes(source.id))
    assert.equal(generations[2].editor.targetComponentId, undefined)
    assert.equal(await instruction.inputValue(), "查看备选库")
    assert.equal(await page.getByText("已保存新的标题。").count(), 0)
    assert.equal(edits.length, 0)
    await page.getByRole("heading", { name: document.title }).waitFor()
    await button("AI 数据源 · 1").click()
    await page.getByLabel("选择 " + source.name).check()
    await button("确认选择").click()
    await button("AI 数据源 · 2").waitFor()
    await page.getByText("已绑定 1 个数据源", { exact: true }).waitFor()
    await instruction.fill("修改标题")
    await checkSaveErrors("**/api/workspaces/" + stored[0].id, "保存修改", [
        "workspace_document_unavailable", "workspace_missing_display", "file_source_changed", "workspace_deleted", "unknown_conflict",
    ], "发送")
    await page.getByRole("heading", { name: "修改后的工作台" }).waitFor()
    assert.equal(await page.getByText("已保存新的标题。").count(), 0)
    assert.equal(generations.length, 4)
    assert.equal(generations[3].datasourceIds.length, 2)
    assert.equal(generations[3].editor.document.queries[0].datasourceId, source.id)
    await button("放弃修改").click()
    await button("AI 数据源 · 1").waitFor()
    await page.getByRole("heading", { name: document.title }).waitFor()
    assert.deepEqual(errors, [])
}
