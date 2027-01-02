import assert from "node:assert/strict"

// The local model supplies only an intent and a field. Use the generated IDs
// when checking real preview and saved SQLite reads.
export default async function assistantControls(page, origin) {
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
    })
    assert.ok(login.ok())
    const workspace = origin + "/api/workspaces"
    const assistant = origin + "/api/assistant/turns"
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const button = name => page.getByRole("button", { name, exact: true }).first()
    const field = name => page.getByLabel(name, { exact: true })
    const errors = []
    const writes = []
    const turns = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === assistant) turns.push(request.postDataJSON())
        if (request.url() === workspace && request.method() === "POST") writes.push("POST")
        if (request.url().startsWith(workspace + "/") && request.method() === "PUT") writes.push("PUT")
    })

    async function send(name, instruction) {
        const input = page.getByRole("textbox", { name, exact: true })
        await input.fill(instruction)
        const pending = page.waitForResponse(assistant)
        await input.press("Enter")
        const response = await pending
        const body = await response.json()
        assert.ok(response.ok(), body.code)
        const draft = body.blocks.find(item => item.kind === "draft")
        assert.ok(draft, JSON.stringify(body.blocks))
        assert.ok(body.dialogueRef)
        return { draft, ref: body.dialogueRef }
    }
    function checkControls(document, expected) {
        const controls = document.components.find(item => item.type === "table").controls
        assert.deepEqual(controls.map(({ field, operator, valueType }) => [field, operator, valueType]), expected)
        assert.ok(controls.every(control => control.id && !("intent" in control)))
        assert.equal(new Set(controls.map(control => control.id)).size, controls.length)
        return Object.fromEntries(controls.map(control => [control.field, control.id]))
    }
    const orders = Array.from({ length: 13 }, (_, i) => "SO-" + String(i + 1).padStart(2, "0"))
    async function displayed(expected) {
        const cells = page.getByRole("cell", { name: /^SO-\d{2}$/ })
        await page.getByRole("cell", { name: expected[0], exact: true }).waitFor()
        await page.waitForFunction(size => document.querySelectorAll("table tbody tr").length === size, expected.length)
        assert.deepEqual(await cells.allTextContents(), expected)
    }
    async function filter(url, values, expected) {
        const pending = page.waitForResponse(r => r.url() === url &&
            r.request().headers()["x-shuriva-page-info"] === "1")
        await button("应用筛选").click()
        const response = await pending
        assert.ok(response.ok(), String(response.status()))
        assert.deepEqual(response.request().postDataJSON().params.controls, values)
        assert.deepEqual((await response.json()).rows.map(row => row.reference), expected)
        await displayed(expected)
    }

    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await field("选择 验收测试库").check()
    await button("确认选择").click()
    const first = await send("描述你想完成的业务任务", "查看订单明细，可以搜索订单号和编号")
    assert.equal(first.draft.mode, "create")
    assert.equal(first.draft.presentation, undefined)
    const search = [["reference", "contains", "text"], ["id", "eq", "integer"]]
    const ids = checkControls(first.draft.document, search)
    await displayed(orders)
    const beforeSearch = await info()
    await field("搜索订单号").fill("SO-0")
    await filter(workspace + "/preview", { [ids.reference]: "SO-0" }, orders.slice(0, 9))
    await field("搜索订单号").clear()
    await field("搜索编号").fill("1")
    await filter(workspace + "/preview", { [ids.id]: "1" }, [orders[0]])
    await button("清空条件").click()
    await displayed(orders)
    assert.equal((await info()).generationRequests, beforeSearch.generationRequests)
    assert.deepEqual(writes, [])

    const saving = page.waitForResponse(r => r.url() === workspace && r.request().method() === "POST")
    const edited = await send("描述工作台需求", "再加一个订单状态筛选，保留原来的搜索")
    assert.equal(turns[1].dialogueRef, first.ref)
    assert.equal(turns[1].conversationId, turns[0].conversationId)
    assert.equal(turns[1].editor.kind, "newDraft")
    assert.equal(edited.draft.mode, "edit")
    assert.equal(edited.draft.presentation, "live")
    assert.deepEqual(edited.draft.document.queries, first.draft.document.queries)
    const updated = checkControls(edited.draft.document, [...search, ["status", "eq", "text"]])
    assert.equal(updated.reference, ids.reference)
    assert.equal(updated.id, ids.id)
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    await review.waitFor()
    assert.deepEqual(writes, [])
    await review.getByRole("button", { name: "确认并保存" }).click()
    const response = await saving
    assert.ok(response.ok(), String(response.status()))
    const saved = await response.json()
    assert.deepEqual(saved.document, edited.draft.document)
    await page.waitForURL(origin + "/community?workspace=" + saved.id)
    await page.getByText("已自动保存", { exact: true }).waitFor()
    const query = workspace + "/" + saved.id + "/query"
    const afterEdit = await info()
    await field("订单状态").fill("paid")
    await filter(query, { [updated.status]: "paid" }, orders.slice(10))
    await page.reload()
    await displayed(orders)
    await field("搜索编号").fill("12")
    await filter(query, { [updated.id]: "12" }, [orders[11]])

    // Only this separate UI check adds enum metadata. All preceding requests
    // went straight to the server. Keep the actual rows and filtering here too.
    await page.route(query, async route => {
        if (route.request().headers()["x-shuriva-page-info"] !== "1") return route.continue()
        const result = await route.fetch()
        const filterOptions = [{ field: "status", equalityOnly: true, values: ["paid", "open"] }]
        await route.fulfill({ response: result, json: { ...await result.json(), filterOptions } })
    })
    await page.reload()
    await displayed(orders)
    const status = page.getByRole("combobox", { name: "订单状态", exact: true })
    await status.selectOption("open")
    await filter(query, { [updated.status]: "open" }, orders.slice(0, 10))
    await button("清空条件").click()
    await displayed(orders)
    assert.equal(await status.inputValue(), "")
    await button("高级筛选").click()
    const dialog = page.getByRole("dialog", { name: "高级筛选" })
    await dialog.getByLabel("筛选字段").selectOption("status")
    assert.deepEqual(await dialog.getByLabel("筛选方式").locator("option").allTextContents(), ["等于", "为空 (NULL)", "非空 (非 NULL)"])
    assert.deepEqual(await dialog.getByLabel("筛选选项").locator("option").allTextContents(), ["选择筛选值", "paid", "open"])
    await page.keyboard.press("Escape")
    assert.equal(turns.length, 2)
    assert.deepEqual(writes, ["POST"])
    const finished = await info()
    assert.equal(finished.generationRequests, afterEdit.generationRequests)
    assert.equal(finished.unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
