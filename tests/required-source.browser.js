import assert from "node:assert/strict"

async function delayedModel(page, origin) {
    const providers = origin + "/api/settings/ai/providers"
    const release = Promise.withResolvers()
    const instruction = "查看近期订单"
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const picker = page.getByRole("dialog", { name: "请选择本次任务使用的数据源" })
    const draft = page.getByRole("dialog", { name: "添加数据源" }).getByLabel("名称", { exact: true })
    await page.route(providers, async route => {
        await release.promise
        await route.continue()
    })
    try {
        await page.goto(origin + "/community?workspace=new")
        await page.getByRole("button", { name: "正在读取模型…" }).waitFor()
        await prompt.fill(instruction)
        await prompt.press("Enter")
        await picker.getByLabel("选择 验收测试库").check()
        await picker.getByRole("button", { name: "添加数据源" }).click()
        await draft.fill("正在填写的来源")
    } finally {
        release.resolve()
    }
    await page.getByLabel("生成模型", { exact: true }).waitFor({ state: "attached" })
    await page.unroute(providers)
    assert.equal(await draft.inputValue(), "正在填写的来源")
    await page.keyboard.press("Escape")
    const manual = page.getByRole("dialog", { name: "选择工作台数据源" })
    await manual.waitFor()
    assert.ok(await manual.getByLabel("选择 验收测试库").isChecked())
    assert.equal(await manual.getByRole("button", { name: "选择并继续" }).count(), 0)
    await manual.getByRole("button", { name: "确认选择" }).click()
    await page.getByRole("button", { name: /已选择 1 个数据源，验收测试库/ }).waitFor()
    assert.equal(await prompt.inputValue(), instruction)
}

export default async function requiredSource(page, origin) {
    page.setDefaultTimeout(15_000)
    const button = name => page.getByRole("button", { name, exact: true })
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const task = page.getByRole("dialog", { name: "请选择本次任务使用的数据源" })
    const choice = page.getByLabel("选择 验收测试库", { exact: true })
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const turns = []
    page.on("request", request => {
        if (request.url() === origin + "/api/assistant/turns") turns.push(request.postDataJSON())
    })
    async function assertIdle() {
        assert.equal(turns.length, 0)
        assert.equal((await info()).generationRequests, 0)
    }

    await page.goto(origin + "/community")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await button("创建工作台").click()
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    await button("订单管理").click()
    const order = await prompt.inputValue()
    assert.match(order, /订单号.*订单状态/)
    await button("发送").click()
    await task.getByText(order, { exact: true }).waitFor()
    assert.ok(await button("选择并继续").isDisabled())
    assert.equal(await choice.isChecked(), false)
    await choice.check()
    await assertIdle()
    await button("取消").click()
    await task.waitFor({ state: "hidden" })
    assert.equal(await prompt.inputValue(), order)
    await button("选择数据源").click()
    assert.equal(await choice.isChecked(), false)
    await choice.check()
    await button("确认选择").click()
    await page.getByRole("button", { name: /已选择 1 个数据源，验收测试库/ }).waitFor()
    assert.equal(await prompt.inputValue(), order)
    await assertIdle()

    await delayedModel(page, origin)
    await assertIdle()

    await page.goto(origin + "/community?workspace=new")
    await page.getByLabel("生成模型", { exact: true }).waitFor()
    await prompt.fill("介绍一下工作台的功能")
    await prompt.press("Enter")
    await task.waitFor()
    await page.keyboard.press("Escape")
    await task.waitFor({ state: "hidden" })
    assert.equal(await prompt.inputValue(), "介绍一下工作台的功能")
    await assertIdle()
    await button("订单管理").click()
    await prompt.press("Enter")
    await task.getByText(order, { exact: true }).waitFor()
    await choice.check()
    await assertIdle()
    await button("选择并继续").click()
    await page.getByRole("cell", { name: "Alpha", exact: true }).waitFor()
    const directory = await (await page.request.get(origin + "/api/datasources")).json()
    assert.equal(turns.length, 1)
    assert.equal(turns[0].instruction, order)
    assert.deepEqual(turns[0].datasourceIds, [directory.find(item => item.name === "验收测试库").id])
    assert.equal(turns[0].continuation, undefined)
    assert.equal((await info()).unexpectedRequests, 0)
}
