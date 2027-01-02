import assert from "node:assert/strict"

export default async function orderPeriods(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const workspace = origin + "/api/workspaces"
    const assistant = origin + "/api/assistant/turns"
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const button = name => page.getByRole("button", { name, exact: true }).first()
    assert.ok((await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })).ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const path = origin + "/api/datasources/" + source.id
    const { preferences } = await (await page.request.get(path + "/schema")).json()
    const tables = [{ name: "commerce_orders", description: "一行一笔订单", columns: [
        { name: "status", description: "paid 表示支付成功，open 表示未支付" },
        { name: "created_at", description: "订单创建时间" },
    ] }]
    assert.ok((await page.request.put(path + "/metadata", { headers, data: { ...preferences, tables } })).ok())
    const errors = []
    const turns = []
    const writes = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === assistant) turns.push(request.postDataJSON())
        if (request.url() === workspace && request.method() === "POST" || request.url().startsWith(workspace + "/") && request.method() === "PUT") {
            writes.push(request.method())
        }
    })
    let calls = 0
    async function send(name, instruction) {
        const input = page.getByRole("textbox", { name, exact: true })
        await input.fill(instruction)
        const pending = page.waitForResponse(assistant)
        await input.press("Enter")
        const response = await pending
        const body = await response.json()
        const { requestBytes } = await info()
        const bytes = requestBytes.slice(calls)
        calls = requestBytes.length
        console.log("Turn %d: %d local model requests, %d bytes", turns.length, bytes.length, bytes.reduce((a, b) => a + b, 0))
        assert.ok(response.ok(), body.code)
        const draft = body.blocks.find(item => item.kind === "draft")
        assert.ok(draft, body.blocks.map(b => b.text ?? b.kind).join(" "))
        const creating = turns.length === 1
        assert.equal(draft.mode, creating ? "create" : "edit")
        assert.equal(draft.presentation, creating ? undefined : "live")
        if (!creating) {
            // Added cards change the layout. A draft alone cannot authorize saving it.
            const review = page.getByRole("dialog", { name: "确认工作台变更" })
            await review.waitFor()
            assert.deepEqual(writes, turns.length === 2 ? [] : ["POST"])
            await review.getByRole("button", { name: "确认并保存" }).click()
        }
        assert.ok(body.dialogueRef)
        return { document: draft.document, ref: body.dialogueRef }
    }
    async function checkMetrics(includeTickets = false) {
        const expected = [["今天", 2], ["昨天", 1], ["最近 7 天", 4], ["最近 30 天", 6]]
        if (includeTickets) expected.push(["工单总工时", 13], ["工单平均工时", 6.5])
        for (const [name, value] of expected) {
            await page.getByRole("region", { name, exact: true }).getByText(String(value), { exact: true }).waitFor()
        }
    }
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收测试库").check()
    await button("确认选择").click()
    const first = await send("描述你想完成的业务任务", "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。")
    const table = first.document.components.find(c => c.type === "table")
    assert.deepEqual(table.controls.map(c => [c.field, c.operator]), [["id", "contains"], ["status", "eq"]])
    await page.getByRole("cell", { name: "SO-09" }).waitFor()

    const [response, edited] = await Promise.all([
        page.waitForResponse(r => r.url() === workspace && r.request().method() === "POST", { timeout: 90_000 }),
        send("描述工作台需求", "还需要做几个统计总数的 今天订单、昨天订单、最近7天、最近30天，我们只需要那种支付成功的。"),
    ])
    assert.equal(turns[1].conversationId, turns[0].conversationId)
    assert.equal(turns[1].dialogueRef, first.ref)
    assert.deepEqual(edited.document.components.find(c => c.type === "table"), table)
    assert.deepEqual(edited.document.queries.find(q => q.id === table.queryId), first.document.queries[0])
    const metrics = edited.document.components.filter(c => c.type === "metric")
    assert.equal(metrics.length, 4)
    assert.ok(metrics.every(c => c.field === "paid_order_total" && c.queryId === "stats"))
    assert.ok(response.ok(), await response.text())
    const saved = await response.json()
    assert.deepEqual(saved.document, edited.document)
    await page.waitForURL(origin + "/community?workspace=" + saved.id)
    await checkMetrics()

    const [updated, work] = await Promise.all([
        page.waitForResponse(r => r.url() === workspace + "/" + saved.id && r.request().method() === "PUT", { timeout: 90_000 }),
        send("描述工作台需求", "再增加两张独立统计卡，分别显示所有工单的总工时和平均工时。"),
    ])
    assert.equal(turns[2].conversationId, turns[0].conversationId)
    assert.equal(turns[2].dialogueRef, edited.ref)
    assert.equal(work.document.components.find(c => c.id === "hours_sum").field, "total_hours")
    assert.equal(work.document.components.find(c => c.id === "hours_avg").field, "average_hours")
    assert.ok(updated.ok(), await updated.text())
    assert.deepEqual((await updated.json()).document, work.document)

    // Each invalid output must be replaced explicitly by the model.
    const { items } = await (await page.request.get(workspace + "/" + saved.id + "/logs?kind=ai")).json()
    for (const { requestId } of turns.slice(1)) {
        const trace = items.find(item => item.requestId === requestId)
        assert.equal(trace?.repair, "accepted")
        const events = trace.events.map(entry => entry.event)
        assert.equal(events.filter(e => e.kind === "model" && e.tool === "propose_workspace").length, 2)
    }
    await page.reload()
    await checkMetrics(true)
    await page.getByRole("cell", { name: "SO-01" }).waitFor()
    const order = page.getByLabel("订单号", { exact: true })
    await order.fill("02")
    await button("应用筛选").click()
    await page.getByRole("cell", { name: "SO-01" }).waitFor({ state: "detached" })
    assert.deepEqual(await page.getByRole("cell", { name: /^SO-/u }).allTextContents(), ["SO-02"])
    await order.clear()
    await page.getByLabel("订单状态", { exact: true }).fill("open")
    await button("应用筛选").click()
    await page.getByRole("cell", { name: "SO-09" }).waitFor()
    assert.deepEqual(await page.getByRole("cell", { name: /^SO-/u }).allTextContents(), ["SO-09"])
    await checkMetrics(true)
    const finished = await info()
    assert.equal(finished.generationRequests, calls)
    assert.equal(finished.unexpectedRequests, 0)
    assert.deepEqual(writes, ["POST", "PUT"])
    assert.deepEqual(errors, [])
}
