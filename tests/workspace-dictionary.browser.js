import assert from "node:assert/strict"

export default async function workspaceDictionary(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const path = "/api/datasources/" + source.id
    const schema = async () => (await page.request.get(origin + path + "/schema")).json()
    // The existing source permits the status probe but has no prior AI analysis.
    const { preferences } = await schema()
    const grant = preferences.access.tables.find(t => t.name === "orders").columns.find(c => c.name === "status")
    Object.assign(grant, { allowAiValues: true, permissionOrigin: "user" })
    const saved = await page.request.put(origin + path + "/metadata", { headers, data: preferences })
    assert.ok(saved.ok(), await saved.text())
    const initial = await schema()
    assert.deepEqual(initial.preferences.tables, [])
    assert.equal(initial.dictionaries, undefined)
    const read = () => post(path + "/dictionary", {
        table: "orders", field: "status", metadataRevision: initial.preferences.revision,
    })
    assert.equal((await read()).revision, 0)
    const errors = []
    const writes = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().startsWith(origin + path) && request.method() !== "GET") writes.push(request.url())
    })
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const field = name => page.getByLabel(name, { exact: true })
    const entries = [
        { value: "open", label: "待支付", color: "orange" },
        { value: "paid", label: "已支付", color: "green" },
    ]
    const request = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选，订单状态翻译成中文并用不同颜色区分。"
    async function create(text) {
        await page.goto(origin + "/community?workspace=new")
        await button("选择数据源").click()
        await field("选择 验收测试库").check()
        await button("确认选择").click()
        const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务", exact: true })
        await prompt.fill(text)
        const pending = page.waitForResponse(origin + "/api/assistant/turns")
        await prompt.press("Enter")
        const response = await pending
        assert.ok(response.ok(), await response.text())
        const reply = await response.json()
        assert.doesNotMatch(JSON.stringify(reply), /privateExtra|privatePayload/)
        const { blocks, traceId } = reply
        const draft = blocks.find(block => block.kind === "draft")
        if (!draft) {
            const trace = await (await page.request.get(origin + "/api/assistant/traces/" + traceId)).json()
            const issues = trace.events?.map(item => item.event).filter(event => event.kind === "rejection")
            assert.fail(JSON.stringify({ blocks, issues }))
        }
        assert.equal(draft?.mode, "create")
        const list = draft.document.components.find(c => c.id === "list")
        const mapping = list.columns?.find(c => c.field === "status")?.dictionary
        assert.deepEqual(mapping?.sort((a, b) => a.value.localeCompare(b.value)), entries)
        const cell = name => page.getByRole("cell", { name, exact: true }).first()
        await cell("已支付").waitFor()
        await cell("待支付").waitFor()
        const tone = label => cell(label).getByText(label, { exact: true }).evaluate(node => getComputedStyle(node).backgroundColor)
        assert.notEqual(await tone("已支付"), await tone("待支付"))
        await field("搜索订单号").fill("SO-11")
        const filter = page.getByRole("combobox", { name: "订单状态", exact: true })
        await filter.selectOption({ label: "已支付" })
        assert.equal(await filter.inputValue(), "paid")
        await button("应用筛选").click()
        await cell("待支付").waitFor({ state: "hidden" })
        await cell("SO-11").waitFor()
        assert.equal(await page.getByRole("cell", { name: /^SO-/ }).count(), 1)
        return { document: draft.document, traceId }
    }
    await create(request)
    const first = await read()
    assert.equal(first.revision, 1)
    assert.deepEqual([...first.entries].sort((a, b) => a.value.localeCompare(b.value)), entries)
    const baseline = await create(request)
    const reused = await (await page.request.get(origin + "/api/assistant/traces/" + baseline.traceId)).json()
    const timeline = reused.events.map(item => item.event)
    assert.ok(timeline.some(e => e.kind === "timing" && e.phase === "sources" && e.ok))
    assert.ok(timeline.some(e => e.kind === "timing" && e.phase === "preflight" && e.ok))
    assert.ok(!timeline.some(e => e.tool === "inspect_field" || e.tool === "apply_field_dictionary"))
    await create("查看订单列表，可以搜索订单号和按订单状态筛选。")
    const repaired = await create(request)
    assert.deepEqual(repaired.document, baseline.document)
    const response = await page.request.get(origin + "/api/assistant/traces/" + repaired.traceId)
    assert.ok(response.ok())
    const trace = await response.json()
    assert.doesNotMatch(JSON.stringify(trace), /SO-\d{2}|"open"|"paid"|待支付|已支付|privateExtra|privatePayload/)
    assert.equal(trace.repair, "accepted")
    const events = trace.events.map(item => item.event)
    assert.ok(events.some(event => event.kind === "decision" && event.reason === "correction" &&
        event.issue === "unrecognized_keys" && event.stage === "contract"))
    const rejection = events.find(event => event.kind === "tool" && event.tool === "propose_workspace" && event.code === "invalid_input")
    assert.match(rejection.proposalVersion, /^[0-9a-f]{16}$/)
    assert.equal(rejection.parameterIssues.length, 2)
    rejection.parameterIssues.forEach((issue, i) => {
        assert.partialDeepStrictEqual(issue, { path: ["components", 0, "controls", i], rule: "unrecognized_keys",
            component: "table", unknownCount: 1, detailRead: false, inline: true })
    })
    const submissions = events.filter(event => event.kind === "model" &&
        ["propose_workspace", "repair_proposal"].includes(event.tool))
    assert.deepEqual(submissions.map(event => event.tool), ["propose_workspace", "repair_proposal"])
    assert.equal(submissions[1].correction, "local")
    assert.partialDeepStrictEqual(trace.correctionUsage, { local: 1, resubmit: 0, calls: 1 })
    assert.deepEqual(await read(), first)
    assert.deepEqual((await schema()).preferences, initial.preferences)
    assert.deepEqual(writes, [], "The browser must not trigger a separate analysis or dictionary update")
    assert.deepEqual(errors, [])
}
