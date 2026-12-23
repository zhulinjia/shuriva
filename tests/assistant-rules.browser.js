import assert from "node:assert/strict"

async function setup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const url = origin + "/api/datasources/" + source.id
    const read = async () => {
        const response = await page.request.get(url + "/schema")
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const update = async data => {
        const response = await page.request.put(url + "/metadata", { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const { tables, preferences } = await read()
    const fingerprint = tables.find(table => table.name === "records").fingerprint
    const original = await update({
        ...preferences,
        tables: [{ name: "records", description: "保留表说明", columns: [{ name: "name", description: "保留字段说明" }] }],
        access: { exportDefault: false, tables: [{ name: "records", columns: [{ name: "name", ai: false, script: false }] }] },
        aiScope: { mode: "selected", tables: [{ name: "records", columns: ["id", "status"] }] },
        semantics: [{ id: crypto.randomUUID(), table: "records", label: "原规则", description: "继续保留", status: "confirmed", fingerprint }],
    })
    const proposal = {
        sourceId: source.id, sourceName: source.name, sourceRevision: original.revision, tableName: "records",
        fingerprint, field: "status", label: "处理状态", description: "根据状态码解释进度", aliases: ["进度", "处理阶段"],
        dictionary: [{ value: "new", label: "待办" }, { value: "done", label: "已完成" }],
    }
    return { read, update, original, proposal, metadata: url + "/metadata" }
}

export default async function assistantRules(page, origin) {
    page.setDefaultTimeout(12_000)
    const { read, update, original, proposal, metadata } = await setup(page, origin)
    const errors = []
    const writes = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === metadata && request.method() === "PUT") writes.push(request.postDataJSON())
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog", { name: "确认新增业务规则" })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()

    // Only the assistant reply is injected. All data source reads and writes reach the temporary server.
    async function suggest(ruleProposal, input = page.getByRole("textbox", { name: "描述你想完成的业务任务" })) {
        await page.route(origin + "/api/assistant/turns", route => route.fulfill({ json: {
            requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
            dialogueRef: "sealed-" + ruleProposal.label,
            blocks: [{ kind: "text", text: "请审阅业务规则。", refs: [], privateContext: true, ruleProposal }],
        } }), { times: 1 })
        await input.fill("记录业务规则 " + ruleProposal.label)
        await button("发送").click()
        await page.getByText("助手建议新增业务规则「" + ruleProposal.label + "」。").waitFor()
        assert.equal(await dialog.count(), 0)
        await button("审阅规则").click()
        await dialog.waitFor()
    }
    async function reject(change, reason) {
        await suggest({ ...proposal, ...change })
        await button("确认新增").click()
        await dialog.getByRole("alert").filter({ hasText: reason }).waitFor()
        assert.ok(await button("确认新增").isDisabled())
        await button("取消").click()
        await dialog.waitFor({ state: "hidden" })
    }
    await suggest(proposal)
    const review = await dialog.innerText()
    for (const expected of ["验收测试库", "records", "status", "处理状态", "根据状态码解释进度", "进度、处理阶段", "new → 待办", "done → 已完成"]) {
        assert.ok(review.includes(expected), expected)
    }
    await button("取消").click()
    await dialog.waitFor({ state: "hidden" })
    assert.equal(writes.length, 0)
    assert.deepEqual((await read()).preferences, original)
    await page.setViewportSize({ width: 375, height: 620 })
    await button("审阅规则").click()
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().bottom <= innerHeight))
    await button("确认新增").click()
    await page.getByText("已保存业务规则「处理状态」。").waitFor()
    assert.equal(writes.length, 1)
    const saved = (await read()).preferences
    assert.equal(saved.revision, original.revision + 1)
    const { id, ...rule } = saved.semantics[1]
    assert.ok(id)
    assert.deepEqual(rule, {
        table: "records", field: "status", fingerprint: proposal.fingerprint, status: "confirmed",
        label: proposal.label, description: proposal.description, aliases: proposal.aliases, dictionary: proposal.dictionary,
    })
    assert.deepEqual({ ...saved, revision: original.revision, semantics: saved.semantics.slice(0, 1) }, original)
    await page.setViewportSize({ width: 1280, height: 720 })
    await reject({ sourceRevision: saved.revision, description: "不允许覆盖" }, "已存在同名规则")
    await reject({ label: "过期建议" }, "数据源版本已变化")
    await reject({ sourceRevision: saved.revision, label: "结构变化", fingerprint: "f".repeat(64) }, "表结构已变化")
    assert.equal(writes.length, 1)
    assert.deepEqual((await read()).preferences, saved)

    // A concurrent edit between the preflight and PUT must also survive.
    await suggest({ ...proposal, sourceRevision: saved.revision, label: "并发修改" })
    await page.route(metadata, async route => {
        await update({ ...saved, tables: [{ name: "records", description: "另一个页面的修改", columns: [] }] })
        await route.continue()
    }, { times: 1 })
    await button("确认新增").click()
    await dialog.getByRole("alert").filter({ hasText: "数据源配置或结构已变化" }).waitFor()
    const latest = (await read()).preferences
    assert.equal(latest.tables[0].description, "另一个页面的修改")
    assert.deepEqual(latest.semantics, saved.semantics)
    assert.equal(writes.length, 2)
    await button("取消").click()
    const turns = []
    page.on("request", request => {
        if (request.url() === origin + "/api/assistant/turns") turns.push(request.postDataJSON())
    })
    await page.route(origin + "/api/assistant/turns", route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        blocks: [{ kind: "evidence", ref: "r1", title: "records", objectRef: "selected-records", columns: ["字段"], rows: [{ cells: ["status"] }] }],
    } }), { times: 1 })
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("看一下结构")
    await button("发送").click()
    await button("选择此表").click()
    for (const label of ["候选术语", "第二个术语"]) {
        await suggest({ ...proposal, label })
        await button("取消").click()
        await dialog.waitFor({ state: "hidden" })
        assert.deepEqual(turns.at(-1).continuation, { objectRef: "selected-records" })
    }
    await suggest({ ...proposal, label: "保存后继续", aliases: ["新别名"], sourceRevision: latest.revision })
    await button("确认新增").click()
    await page.getByText(/已保存业务规则.*请重新选择/).waitFor()
    await suggest({ ...proposal, label: "再次提问" })
    assert.equal(turns.at(-1).continuation?.objectRef, undefined)
    assert.equal(turns.at(-1).dialogueRef, "sealed-保存后继续")
    await button("取消").click()
    await dialog.waitFor({ state: "hidden" })

    const document = {
        version: 2, title: "规则测试", queries: [{ id: "q", datasourceId: proposal.sourceId, table: "records", fields: ["id", "status"] }],
        components: [{ id: "table", type: "table", queryId: "q", title: "记录" }],
    }
    await page.route(origin + "/api/assistant/turns", route => route.fulfill({ json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(), dialogueRef: "sealed-editor",
        blocks: [{ kind: "draft", mode: "create", document }],
    } }), { times: 1 })
    const goal = "创建规则测试工作台"
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill(goal)
    await button("发送").click()
    await button("保存工作台").waitFor()
    const expand = button("查看 AI 对话与模型")
    if (await expand.isVisible()) await expand.click()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    await suggest({ ...proposal, label: "编辑中确认", aliases: ["审核状态"], sourceRevision: (await read()).preferences.revision }, editor)
    const prior = turns.at(-1)
    await button("确认新增").click()
    await page.getByText("已保存业务规则「编辑中确认」。").waitFor()
    await page.getByText(goal, { exact: true }).waitFor()
    await suggest({ ...proposal, label: "继续编辑" }, editor)
    const continued = turns.at(-1)
    assert.equal(continued.conversationId, prior.conversationId)
    assert.equal(continued.dialogueRef, "sealed-编辑中确认")
    assert.equal(continued.continuation, undefined)
    await button("取消").click()
    assert.deepEqual(errors, [])
}
