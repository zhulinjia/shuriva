import assert from "node:assert/strict"

export default async function generationLimit(page, origin) {
    const post = (path, data) => page.request.post(origin + "/api/" + path, {
        headers: { origin, "x-shuriva-request": "1" }, data,
    })
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { path } = await info()
    assert.equal((await post("auth/login", { username: "admin", password: "shuriva" })).status(), 200)
    const ids = []
    for (let index = 1; index <= 11; index++) {
        const created = await post("datasources", { name: "样本 " + index, engine: "sqlite", config: { path } })
        assert.equal(created.status(), 201)
        ids.push((await created.json()).id)
    }
    const instruction = "查看记录"
    const profiles = await (await page.request.get(origin + "/api/settings/ai/providers")).json()
    const model = profiles.providers.find((profile) => profile.serviceId === profiles.activeServiceId)
    const invalid = await post("assistant/turns", {
        instruction, datasourceIds: ids, surface: "create", requestId: crypto.randomUUID(),
        aiModel: { serviceId: model.serviceId, provider: model.provider, modelId: model.defaultModel, serviceRevision: model.revision },
    })
    assert.equal(invalid.status(), 400)
    assert.equal((await info()).generationRequests, 0)

    await page.goto(origin)
    const main = page.locator("#main-content")
    await main.getByRole("button", { name: "创建工作台", exact: true }).first().click()
    await main.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill(instruction)
    await main.getByRole("button", { name: "选择数据源" }).click()
    const picker = page.getByRole("dialog", { name: "选择工作台数据源" })
    const option = (index) => picker.getByLabel("选择 样本 " + index, { exact: true })
    for (let index = 1; index <= 10; index++) await option(index).check()
    assert.equal(await option(11).isDisabled(), true)
    await picker.getByText(/已达上限/).waitFor()
    await option(1).uncheck()
    const search = picker.getByPlaceholder("搜索名称或数据源类型…")
    await search.fill("样本 11")
    await option(11).check()
    await search.fill("")
    assert.equal(await option(1).isDisabled(), true)
    await picker.getByRole("button", { name: "确认选择" }).click()

    // Inspect the final request without sending it to a model.
    await page.route(origin + "/api/assistant/turns", (route) => route.fulfill({ status: 503, json: { error: "测试停止" } }))
    const [request] = await Promise.all([
        page.waitForRequest(origin + "/api/assistant/turns"),
        main.getByRole("button", { name: "发送" }).click(),
    ])
    assert.deepEqual(request.postDataJSON().datasourceIds, ids.slice(1))
    assert.equal((await info()).generationRequests, 0)

    // A second device removes an extra source after selection. Reopening must release that slot.
    const removed = await page.request.delete(origin + "/api/datasources/" + ids[10], {
        headers: { origin, "x-shuriva-request": "1" },
    })
    assert.ok(removed.ok())
    await main.getByRole("button", { name: /已选择 10 个数据源/ }).click()
    await picker.getByText(/已选的 1 个来源不在当前列表中/).waitFor({ timeout: 5000 })
    await picker.getByRole("button", { name: "移除失效选择" }).click()
    await option(1).check()
    await picker.getByRole("button", { name: "确认选择" }).click()
    const [corrected] = await Promise.all([
        page.waitForRequest(origin + "/api/assistant/turns"),
        main.getByRole("button", { name: "发送" }).click(),
    ])
    assert.deepEqual(corrected.postDataJSON().datasourceIds, [...ids.slice(1, 10), ids[0]])
    const replacement = await post("datasources", { name: "样本 11", engine: "sqlite", config: { path } })
    assert.equal(replacement.status(), 201)
    ids[10] = (await replacement.json()).id

    // Saved documents may bind more sources than one generation request accepts.
    const title = "十一源计数"
    const queries = ids.map((datasourceId, i) => ({ id: "query" + i, datasourceId, table: "records", fields: ["id"], operation: { id: "data.query", version: 2 }, sql: "SELECT id FROM records", identity: "id" }))
    const components = queries.map(({ id }, i) => ({ id: "card" + i, queryId: id, type: "count", title: "数量" + (i + 1) }))
    const created = await post("workspaces", { version: 3, title, queries, components })
    assert.equal(created.status(), 201)
    await page.goto(origin)
    await main.getByRole("button", { name: title, exact: true }).click()
    await main.getByRole("button", { name: "展开 AI" }).click()
    await main.getByText(/暂不支持用 AI 整体修改/).waitFor()
    const edit = main.getByRole("textbox", { name: "描述工作台需求" })
    assert.equal(await edit.isEnabled(), true)
    await main.getByText(/当前仅可对话/).waitFor()
    await main.getByRole("button", { name: "修改指标卡：数量1", exact: true }).click()
    await main.getByRole("button", { name: "仅限此组件", exact: true }).click()
    await edit.fill("把标题改为总数")
    const submit = main.getByRole("button", { name: "发送" })
    const [explanation] = await Promise.all([page.waitForRequest(origin + "/api/assistant/turns"), submit.click()])
    assert.equal(explanation.postDataJSON().consultation, true)
    assert.deepEqual(explanation.postDataJSON().datasourceIds, [])
    assert.equal(explanation.postDataJSON().editor, undefined)
    await main.getByRole("button", { name: /AI 数据源.*11/ }).click()
    await picker.getByText(/请至少取消 1 个/).waitFor()
    const confirm = picker.getByRole("button", { name: "确认选择" })
    assert.equal(await confirm.isDisabled(), true)
    await option(11).uncheck()
    await confirm.click()
    const [targeted] = await Promise.all([page.waitForRequest(origin + "/api/assistant/turns"), submit.click()])
    const body = targeted.postDataJSON()
    assert.equal(body.editor.targetComponentId, "card0")
    assert.deepEqual(body.datasourceIds, ids.slice(0, 10))
    assert.deepEqual(body.editor.document.queries.map((query) => query.datasourceId), ids)

    // A restricted component still requires its own source. Clearing the restriction
    // allows an independent query, without attaching that component as a focus.
    await main.getByRole("button", { name: "解除限制" }).waitFor()
    await main.getByRole("button", { name: /AI 数据源.*10/ }).click()
    await option(1).uncheck()
    await confirm.click()
    await main.getByText("请选择这个组件绑定的数据源。", { exact: true }).waitFor()
    const [restricted] = await Promise.all([page.waitForRequest(origin + "/api/assistant/turns"), submit.click()])
    assert.equal(restricted.postDataJSON().consultation, true)
    assert.equal(restricted.postDataJSON().editor, undefined)
    assert.equal(restricted.postDataJSON().focus, undefined)
    await main.getByRole("button", { name: "解除限制" }).click()
    await main.getByText(/本轮仅可独立查询/).waitFor()
    await edit.fill("查一下其他数据源")
    const [independent] = await Promise.all([page.waitForRequest(origin + "/api/assistant/turns"), submit.click()])
    const query = independent.postDataJSON()
    assert.deepEqual(query.datasourceIds, ids.slice(1, 10))
    assert.equal(query.focus, undefined)
    assert.equal(query.editor.targetComponentId, undefined)
    assert.equal(query.editor.recent, undefined)
    assert.equal((await info()).generationRequests, 0)
}
