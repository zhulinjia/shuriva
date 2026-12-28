import assert from "node:assert/strict"

export default async function assistantTurn(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const calls = []
    let reads = 0
    const previewKinds = []
    let saves = 0
    page.on("request", (request) => {
        const url = new URL(request.url())
        if (url.pathname === "/api/assistant/turns") calls.push(request.postDataJSON())
        if (url.pathname === "/api/workspaces/preview") {
            reads++
            previewKinds.push(request.headers()["x-shuriva-page-info"])
        }
        if (request.method() === "POST" && url.pathname === "/api/workspaces") saves++
    })
    await page.goto(origin + "/community?workspace=new")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await prompt.fill("列出这些表")
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    await button("发送").click()
    await page.getByRole("dialog", { name: "请选择本次任务使用的数据源" }).waitFor()
    assert.deepEqual(calls, [])
    await page.getByLabel("选择 验收测试库").check()
    await button("选择并继续").click()
    await page.getByRole("cell", { name: "records", exact: true }).waitFor()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].datasourceIds.length, 1)
    assert.equal(calls[0].continuation, undefined)
    assert.equal(await button("保存工作台").count(), 0)
    assert.equal(reads, 0)
    assert.equal(calls[0].instruction, "列出这些表")
    assert.equal(calls[0].surface, "create")
    assert.equal(calls[0].intent, undefined)
    const url = origin + "/api/assistant/turns"
    await page.route(url, (route) => route.fulfill({
        json: { requestId: crypto.randomUUID(), traceId: crypto.randomUUID(), blocks: [{ kind: "text", text: "late", refs: [] }] },
    }), { times: 1 })
    await prompt.fill("创建记录工作台")
    await button("发送").click()
    await page.getByText(/请求已变化/).waitFor()
    assert.equal(await prompt.inputValue(), "创建记录工作台")
    assert.equal(await page.getByText("late").count(), 0)
    assert.equal(reads, 0)
    const total = page.waitForResponse((res) => res.url().endsWith("/api/workspaces/preview") &&
        res.request().headers()["x-shuriva-page-info"] === "total")
    await button("发送").click()
    await page.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    assert.equal(await button("打开实时预览").count(), 0)
    assert.ok((await total).ok())
    assert.deepEqual(previewKinds.sort(), ["1", "total"])
    assert.equal(saves, 0)
    await page.getByLabel("描述工作台需求").fill("介绍当前工作台")
    await button("发送").click()
    await page.getByText("这是记录查询工作台。").waitFor()
    assert.equal(calls.at(-1).editor.kind, "newDraft")
    assert.equal(calls.at(-1).editor.localRevision, 0)
    assert.equal(await page.getByRole("dialog", { name: "确认工作台变更" }).count(), 0)
    assert.doesNotMatch(JSON.stringify(calls.at(-1)), /Alpha|Beta|Gamma/)
    assert.equal(reads, 2)
    assert.equal(saves, 0)
    return { turns: calls.length, reads, saves }
}
