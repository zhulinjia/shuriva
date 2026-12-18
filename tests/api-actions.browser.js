import assert from "node:assert/strict"

export default async function apiActions(page, origin) {
    page.setDefaultTimeout(12000)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const endpoint = new URL((await info()).provider).origin + "/fixture-api"
    async function mount(name, op, schema) {
        const source = {
            name, schema, engine: schema ? "graphql" : "rest", endpoint: endpoint + (schema ? "/dispatch-graphql" : ""),
            auth: { kind: "none" }, operations: [{
                kind: "write", enabled: true, ai: false, automatic: false, page: { kind: "none" },
                fields: [], inputs: [], method: "POST", result: [], ...op,
            }],
        }
        const response = await page.request.post(origin + "/api/datasources/api", { headers, data: { source, revision: 0 } })
        assert.ok(response.ok(), await response.text())
        return (await response.json()).id
    }
    const rest = await mount("处理服务", { id: "dispatch", name: "创建工单", path: "/dispatch",
        inputs: [{ key: "label", type: "string", label: "工单名称", required: true }] })
    const graph = await mount("发布服务", { id: "publish", name: "发布通知", path: "", root: "publish" },
        "type Query { count: Int } type Mutation { publish: Boolean! }")
    const errors = []
    const calls = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().includes("/api/actions/")) calls.push(request.url().split("/").pop())
        if (request.url().startsWith(endpoint)) errors.push("direct upstream request")
    })
    const by = (parent, role, name) => parent.getByRole(role, { name, exact: true })
    const button = (parent, name) => by(parent, "button", name)
    const click = (parent, name) => button(parent, name).click()
    const dialog = name => by(page, "dialog", name)
    const action = name => by(page, "region", name)
    const actual = async () => (await info()).dispatched
    await page.goto(origin + "/community?workspace=new")
    await click(page, "接口操作")
    const create = dialog("创建操作工作台")
    await create.getByLabel("工作台名称").fill("操作台")
    await create.getByRole("combobox", { name: "接口数据源" }).selectOption(rest)
    await create.getByRole("checkbox", { name: /创建工单/ }).check()
    await click(create, "创建草稿")
    await action("创建工单").waitFor()
    assert.equal(await button(page, "核对操作").count(), 0)
    const root = origin + "/api/workspaces"
    // Simulate a source edit in another tab before the draft is saved for the first time.
    const settingsUrl = origin + "/api/datasources/" + rest + "/api"
    const settings = await (await page.request.get(settingsUrl)).json()
    settings.source.operations[0].ai = true
    const changed = await page.request.put(settingsUrl, { headers, data: { source: settings.source, revision: settings.revision } })
    assert.ok(changed.ok(), await changed.text())
    const createResponse = () => page.waitForResponse(r => r.url() === root && r.request().method() === "POST")
    const refused = createResponse()
    await click(page, "保存工作台")
    assert.equal((await refused).status(), 409)
    await click(page, "管理接口操作")
    const rebind = dialog("管理接口操作")
    await rebind.getByRole("checkbox", { name: /处理服务.*操作 dispatch/ }).check()
    const saving = createResponse()
    await click(rebind, "确认并重新绑定")
    const saved = await saving
    assert.ok(saved.ok(), await saved.text())
    const ws = await saved.json()
    assert.equal(ws.document.apiActions.length, 1)
    assert.deepEqual(ws.document.components, [])
    await page.waitForURL(origin + "/community?workspace=" + ws.id)
    const prepare = async name => {
        await click(action(name), "核对操作")
        const verify = dialog("确认执行接口操作")
        await verify.waitFor()
        return verify
    }
    const form = action("创建工单")
    await form.getByLabel(/工单名称/).fill("local-ticket")
    const first = await prepare("创建工单")
    assert.match(await first.textContent(), /POST .*fixture-api\/dispatch/)
    assert.match(await first.textContent(), /local-ticket/)
    assert.deepEqual(await actual(), [])
    await click(first, "取消")
    await first.waitFor({ state: "hidden" })
    const second = await prepare("创建工单")
    assert.deepEqual(calls, ["prepare", "cancel", "prepare"])
    assert.deepEqual(await actual(), [])
    await click(second, "授权并执行一次")
    await page.getByText("已受理，等待核对").waitFor()
    assert.deepEqual(await actual(), ["rest"])
    assert.ok(await button(form, "核对操作").isDisabled())
    await page.reload()
    await click(page, "修改工作台标题")
    await page.getByLabel("工作台标题", { exact: true }).fill("保留中的草稿")
    const updateResponse = () => page.waitForResponse(r => r.url() === root + "/" + ws.id && r.request().method() === "PUT")
    const blocked = updateResponse()
    await click(page, "应用标题")
    assert.equal((await blocked).status(), 409)
    assert.ok(await button(form, "核对操作").isDisabled())
    await click(page, "核对结果")
    const resolve = dialog("核对执行结果")
    await resolve.getByRole("combobox", { name: "实际结果" }).selectOption("succeeded")
    assert.ok(await button(resolve, "确认登记").isDisabled())
    await resolve.getByRole("checkbox").check()
    await click(resolve, "确认登记")
    await resolve.waitFor({ state: "hidden" })
    await button(page, "操作记录（1）").click()
    await page.getByText(/已成功（人工核对）/).waitFor()
    const log = await (await page.request.get(root + "/" + ws.id + "/logs?kind=operation")).json()
    for (const [code, outcome] of [["api_prepare", "pending"], ["api_cancel", "cancelled"], ["api_confirm", "accepted"], ["api_resolve", "succeeded"]]) {
        assert.ok(log.items.some(item => item.code === code && item.outcome === outcome), code)
    }
    assert.doesNotMatch(JSON.stringify(log), /local-ticket|fixture-api|创建工单|ticket|inputs/)
    const retry = updateResponse()
    await click(page, "保存修改")
    const retried = await retry
    assert.equal(retried.status(), 200, await retried.text())
    assert.equal((await retried.json()).document.title, "保留中的草稿")
    assert.deepEqual(await actual(), ["rest"])
    const manage = dialog("管理接口操作")
    async function update(change) {
        await click(page, "管理接口操作")
        await change()
        const saving = page.waitForResponse(r => r.url() === root + "/" + ws.id && r.request().method() === "PUT")
        await click(manage, "保存操作配置")
        const response = await saving
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const two = await update(async () => {
        await manage.getByRole("combobox", { name: "接口数据源" }).selectOption(graph)
        await manage.getByRole("checkbox", { name: /发布通知/ }).check()
    })
    assert.equal(two.document.apiActions.length, 2)
    await action("发布通知").waitFor()
    const third = await prepare("发布通知")
    assert.match(await third.textContent(), /Mutation .*fixture-api\/dispatch-graphql · publish/)
    assert.deepEqual(await actual(), ["rest"])
    await click(third, "授权并执行一次")
    await action("发布通知").getByText("执行成功。").waitFor()
    assert.deepEqual(await actual(), ["rest", "mutation"])
    const one = await update(async () => {
        await manage.getByRole("combobox", { name: "接口数据源" }).selectOption(rest)
        await manage.getByRole("checkbox", { name: /创建工单/ }).uncheck()
    })
    assert.equal(one.document.apiActions.length, 1)
    assert.equal(one.document.apiActions[0].datasourceId, graph)
    await action("创建工单").waitFor({ state: "detached" })
    await click(page, "版本历史")
    const history = dialog("版本历史")
    await click(history, "查看版本 " + two.revision)
    await by(history, "region", "创建工单").waitFor()
    assert.equal(await button(history, "核对操作").count(), 0)
    await click(history, "恢复此版本")
    await history.waitFor({ state: "hidden" })
    await click(page, "确认恢复")
    await action("创建工单").waitFor()
    await action("发布通知").waitFor()
    assert.deepEqual(await actual(), ["rest", "mutation"])
    assert.deepEqual(calls, ["prepare", "cancel", "prepare", "confirm", "resolve", "prepare", "confirm"])
    assert.equal((await info()).unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
