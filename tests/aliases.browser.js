import assert from "node:assert/strict"

export default async function aliases(page, origin) {
    page.setDefaultTimeout(20_000)
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const field = name => page.getByLabel(name, { exact: true })
    const assistant = origin + "/api/assistant/turns"
    const workspace = origin + "/api/workspaces"
    const errors = []
    let turns = 0
    let saves = 0
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === assistant) turns++
        if (request.url() === workspace && request.method() === "POST") saves++
    })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await field("选择 验收测试库").check()
    await button("确认选择").click()
    const input = page.getByRole("textbox", { name: "描述你想完成的业务任务", exact: true })
    await input.fill("查看记录编号和名称，支持名称搜索和按状态筛选，列表不展示状态。")
    const pending = page.waitForResponse(assistant)
    await input.press("Enter")
    const response = await pending
    assert.ok(response.ok(), String(response.status()))
    const reply = await response.json()
    const draft = reply.blocks.find(block => block.kind === "draft")
    assert.equal(draft?.mode, "create")
    const query = draft.document.queries[0]
    assert.deepEqual(query.fields, ["id", "display_name"])
    assert.deepEqual(query.inputs, ["status"])
    const controls = draft.document.components[0].controls
    assert.deepEqual(controls.map(c => c.field), ["display_name", "status"])
    const trace = await page.request.get(origin + "/api/assistant/traces/" + reply.traceId)
    assert.ok(trace.ok())
    const { repair, events } = await trace.json()
    assert.equal(repair, "accepted")
    const failures = events.map(item => item.event).filter(event => event.kind === "rejection")
    assert.deepEqual(failures.map(failure => failure.path), [["queries", 0, "inputs", 0]])
    assert.ok(events.some(({ event }) => event.kind === "decision" && event.reason === "correction" &&
        event.stage === "binding" && event.issue === "query_input_alias"))

    async function displayed(expected) {
        await page.waitForFunction(size => document.querySelectorAll("table tbody tr").length === size, expected.length)
        const cells = page.getByRole("cell", { name: /^(Alpha|Beta|Gamma)$/ })
        assert.deepEqual(await cells.allTextContents(), expected)
    }
    async function filter(expected) {
        const pending = page.waitForResponse(r => r.url() === workspace + "/preview" &&
            r.request().headers()["x-shuriva-page-info"] === "1")
        await button("应用筛选").click()
        const result = await pending
        assert.ok(result.ok(), String(result.status()))
        const { rows } = await result.json()
        assert.deepEqual(rows.map(row => row.display_name), expected)
        assert.ok(rows.every(row => !("status" in row) && !("name" in row)))
        await displayed(expected)
    }
    await displayed(["Alpha", "Beta", "Gamma"])
    await field("记录状态").fill("new")
    await filter(["Alpha", "Gamma"])
    await field("搜索名称").fill("mm")
    await filter(["Gamma"])
    assert.equal(turns, 1)
    assert.equal(saves, 0)
    assert.deepEqual(errors, [])
}
