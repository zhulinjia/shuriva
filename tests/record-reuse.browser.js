import assert from "node:assert/strict"

// Only the model's planning response is scripted. The application prepares
// each candidate, checks the SQLite bindings and persists approved edits.
export default async function recordReuse(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + "/api" + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const base = { datasourceId: source.id, table: "records", operation: { id: "data.query", version: 2 } }
    const form = { operations: ["update"], updateEntry: "row", keyField: "id", fields: [{ field: "status" }] }
    const saved = await post("/workspaces", {
        version: 2, title: "客户跟进与工单",
        queries: [
            { ...base, id: "a", fields: ["id", "customer", "status"], sql: "SELECT id, name AS customer, status FROM records ORDER BY id" },
            { ...base, id: "b", identity: "id", fields: ["id", "name", "status"], sql: "SELECT id, name, status FROM records ORDER BY id DESC" },
        ],
        components: [
            { id: "contacts", queryId: "a", type: "table", title: "客户跟进", columns: [{ field: "status", format: "badge" }],
                recordView: { kind: "cards", titleField: "customer", emphasis: ["id"],
                    sections: [{ title: "内部备注组", columns: 2, fields: ["status"] }] } },
            { id: "tickets", queryId: "b", type: "table", title: "工单", form, columns: [
                { field: "name", displayPlan: { version: 1, rules: [{
                    id: crypto.randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: "private-condition" },
                    then: { op: "literal", value: "private-result" },
                }] } },
            ] },
        ],
    })
    const url = origin + "/api/workspaces/" + saved.id
    const read = async () => (await page.request.get(url)).json()
    const errors = []
    const writes = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === url && request.method() === "PUT") writes.push(request.postDataJSON())
        if (request.url().startsWith(origin + "/api/database/")) errors.push(request.url())
    })
    const button = name => page.getByRole("button", { name, exact: true })
    const input = page.getByLabel("描述工作台需求", { exact: true })
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    const setup = page.getByRole("dialog", { name: "借用记录展示" })
    const expected = { kind: "cards", titleField: "name", emphasis: ["id"], sections: [{ title: "分组 1", columns: 2, fields: ["status"] }] }
    async function commit(name) {
        const response = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await button(name).click()
        const result = await response
        assert.ok(result.ok(), await result.text())
        const stored = await result.json()
        assert.equal((await read()).revision, stored.revision)
        return stored.document
    }
    async function send(text) {
        if (!await input.isVisible()) await button("展开 AI").click()
        const response = page.waitForResponse(origin + "/api/assistant/turns")
        await input.fill(text)
        await input.press("Enter")
        const reply = await response
        const body = await reply.json()
        assert.ok(reply.ok() && body.blocks?.some(b => b.kind === "draft"), JSON.stringify(body))
        await review.waitFor()
        const summary = await review.innerText()
        assert.doesNotMatch(summary, /SELECT|Alpha|Beta|内部备注组|private-/)
        return summary
    }
    await page.goto(origin + "/community?workspace=" + saved.id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    // Returning after the user cancelled and applied a manual change cannot overwrite it.
    const waiting = Promise.withResolvers()
    const release = Promise.withResolvers()
    const returned = Promise.withResolvers()
    await page.route(origin + "/api/assistant/turns", async route => {
        const reply = await route.fetch()
        waiting.resolve()
        await release.promise
        try { await route.fulfill({ response: reply }) } finally { returned.resolve() }
    }, { times: 1 })
    if (!await input.isVisible()) await button("展开 AI").click()
    await input.fill("复制工单")
    await input.press("Enter")
    await waiting.promise
    await button("取消请求").click()
    await button("调整布局").click()
    async function open() {
        await button("管理组件 工单").click()
        await page.getByRole("menuitem", { name: "借用记录展示" }).click()
        await setup.waitFor()
        assert.ok(await button("应用到布局").isDisabled())
        await setup.getByLabel("对应字段 customer").selectOption("name")
        await setup.getByRole("checkbox", { name: /通用格式/ }).check()
        await setup.getByText(/彩色标签/).waitFor()
        assert.ok(await button("应用到布局").isEnabled())
    }
    await open()
    await setup.getByRole("button", { name: "取消", exact: true }).click()
    assert.deepEqual(writes, [])
    await open()
    await page.setViewportSize({ width: 390, height: 800 })
    assert.ok(await setup.evaluate(el => el.scrollWidth <= el.clientWidth))
    await button("应用到布局").click()
    const manual = await commit("应用布局")
    release.resolve()
    await returned.promise
    await page.setViewportSize({ width: 1366, height: 830 })
    assert.deepEqual(manual, { ...saved.document, components: [saved.document.components[0],
        { ...saved.document.components[1], recordView: expected, columns: [...saved.document.components[1].columns, { field: "status", format: "badge" }] }] })
    await page.getByText("分组 1", { exact: true }).first().waitFor()
    assert.ok(await button("编辑此条记录").first().isEnabled())
    assert.equal(await review.count(), 0)
    assert.equal(writes.length, 1)
    assert.deepEqual(await commit("撤销"), saved.document)
    assert.deepEqual(await commit("重做"), manual)
    assert.deepEqual(await commit("撤销"), saved.document)
    const instruction = "工单借用客户跟进卡片的排列"
    assert.match(await send(instruction), /customer → name/)
    await button("保留当前草稿").click()
    assert.deepEqual((await read()).document, saved.document)
    await send(instruction)
    const borrowed = await commit("确认并保存")
    assert.deepEqual(borrowed, { ...saved.document, components: [saved.document.components[0], { ...saved.document.components[1], recordView: expected }] })
    assert.match(await send("把编号放到副标题"), /副标题 id/)
    const moved = await commit("确认并保存")
    assert.deepEqual(moved.components[1], { ...saved.document.components[1], recordView: {
        kind: "cards", titleField: "name", subtitleField: "id", sections: expected.sections,
    } })
    assert.match(await send("复制工单"), /独立保存查询/)
    const duplicated = await commit("确认并保存")
    await page.getByText("副本及其显示规则已保存，原组件保持不变。", { exact: true }).waitFor()
    assert.notEqual(duplicated.components[2].columns[0].displayPlan.rules[0].id, moved.components[1].columns[0].displayPlan.rules[0].id)
    assert.deepEqual(duplicated.components.slice(0, 2), moved.components)
    assert.deepEqual(duplicated.queries.slice(0, 2), saved.document.queries)
    assert.notEqual(duplicated.components[2].queryId, "b")
    assert.equal(duplicated.components[2].form, undefined)
    await page.reload()
    await page.getByText("工单 副本", { exact: true }).first().waitFor()
    assert.deepEqual((await read()).document, duplicated)
    await button("版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await history.getByRole("button", { name: "查看版本 " + (saved.revision + 1), exact: true }).click()
    await history.getByText("分组 1", { exact: true }).first().waitFor()
    assert.deepEqual(await commit("恢复此版本"), manual)
    assert.deepEqual(await commit("撤销"), duplicated)
    assert.deepEqual(errors, [])
}
