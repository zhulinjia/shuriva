import assert from "node:assert/strict"
import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

async function addAlternateModel(page, origin, headers) {
    const endpoint = origin + "/api/settings/ai/providers"
    const { providers, activeServiceId } = await (await page.request.get(endpoint)).json()
    const { serviceId, serviceName, baseUrl, defaultModel, models, revision } = providers.find((profile) => profile.serviceId === activeServiceId)
    const response = await page.request.put(endpoint, {
        headers, data: {
            provider: "custom", serviceId, serviceName, baseUrl, defaultModel, revision,
            models: [...models, { id: "test-alt-model", label: "备用模型", enabled: true }],
        },
    })
    assert.ok(response.ok())
    return serviceId
}

async function checkModelChange(page, { serviceId, prompt, button, requests, send }) {
    const chooser = page.getByLabel("生成模型", { exact: true })
    const alternate = JSON.stringify({ provider: "custom", serviceId, modelId: "test-alt-model" })
    const goal = "做一张订单表"
    const continuing = page.getByText(`继续原需求「${goal}」`, { exact: true })
    await send(goal)
    await button("付款日").click()
    const before = requests.length
    await chooser.selectOption(alternate)
    await continuing.waitFor()
    assert.equal(requests.length, before)
    assert.equal(await prompt.inputValue(), "付款日")
    assert.equal(await button("付款日").count(), 0)
    assert.equal(await page.getByText("按哪一天筛选？").count(), 0)
    await send()
    await page.getByText("需要多长时间范围？").waitFor()
    assert.equal(requests.at(-1).aiModel.modelId, "test-alt-model")
    assert.equal(requests.at(-1).instruction, "付款日")
    assert.deepEqual(requests.at(-1).continuation, { goal })

    await prompt.fill("最近一周")
    await chooser.selectOption("")
    await continuing.waitFor()
    await page.getByText("已补充「付款日」").waitFor()
    assert.equal(await prompt.inputValue(), "最近一周")
    assert.equal(await page.getByText("需要多长时间范围？").count(), 0)
    await send()
    await page.getByText("已收到日期范围。").waitFor()
    assert.equal(requests.at(-1).aiModel.modelId, "test-model")
    assert.equal(requests.at(-1).instruction, "最近一周")
    assert.deepEqual(requests.at(-1).continuation, { goal, clarification: "付款日" })

    await send(goal)
    await button("下单日").click()
    await chooser.selectOption(alternate)
    await continuing.waitFor()
    await button("另起问题").click()
    await continuing.waitFor({ state: "hidden" })
    assert.equal(await prompt.inputValue(), "下单日")
}

export default async function continuation(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const cell = (name) => page.getByRole("cell", { name, exact: true }).first()
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const serviceId = await addAlternateModel(page, origin, headers)
    const { catalogPath } = await info()
    const catalog = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: "验收目录", engine: "sqlite", config: { path: catalogPath } },
    })
    assert.ok(catalog.ok())
    const requests = []
    const pages = []
    page.on("request", (request) => {
        if (request.url() === origin + "/api/assistant/turns") requests.push(request.postDataJSON())
        if (request.url() === origin + "/api/assistant/evidence-page") pages.push(request.postDataJSON())
    })
    const send = async (text) => {
        if (text) await prompt.fill(text)
        await button("发送").click()
    }
    const revisit = async () => {
        await button("数据源").click()
        await page.getByRole("heading", { name: "数据源", exact: true }).waitFor()
        await openWorkspaceCreation(page)
        await prompt.waitFor()
    }
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收目录").check()
    await button("确认选择").click()
    await send("请我选择")
    const option = page.getByRole("button", { name: /^验收目录 · dataset_/ }).first()
    await option.click()
    const firstLabel = await option.innerText()
    assert.equal(await prompt.inputValue(), firstLabel)
    await revisit()
    assert.equal(await prompt.inputValue(), firstLabel)
    assert.equal(requests.length, 1)
    await send("第二个")
    await page.getByText("已收到待核对的顺序。").waitFor()
    const { choices, choicesRef, goal, objectRef } = requests.at(-1).continuation
    assert.equal(choices[0].label, firstLabel)
    assert.match(choices[1].label, /^验收目录 · dataset_/)
    assert.ok(choicesRef)
    assert.equal(goal, "请我选择")
    assert.equal(objectRef, undefined)
    await send("请我选择")
    await option.click()
    await revisit()
    await send()
    await page.getByText("要怎么整理？", { exact: true }).waitFor()
    const selected = requests.at(-1).continuation
    assert.deepEqual(Object.keys(selected).sort(), ["goal", "objectRef"])
    await send("列出可选条件")
    await button("按编号").click()
    const resumed = requests.at(-1).continuation
    assert.ok(resumed.choicesRef)
    assert.deepEqual(resumed, { ...selected, choices: [], choicesRef: resumed.choicesRef })
    await send("按字段编号")
    await page.getByText("已收到选定对象。").waitFor()
    assert.equal(requests.at(-1).continuation.objectRef, selected.objectRef)
    assert.equal(requests.at(-1).continuation.goal, selected.goal)
    assert.ok(requests.at(-1).continuation.choicesRef)
    const beforeExpired = (await info()).generationRequests
    await page.route(origin + "/api/assistant/turns", (route) => route.continue({
        postData: JSON.stringify({ ...route.request().postDataJSON(), continuation: { ...selected, objectRef: "expired" } }),
    }), { times: 1 })
    await send("继续查看该表")
    await page.getByRole("alert").filter({ hasText: "清除后将使用当前勾选的数据源" }).waitFor()
    const count = requests.length
    await prompt.fill("继续查看列名")
    assert.ok(await button("发送").isDisabled())
    await prompt.press("Enter")
    assert.equal(requests.length, count)
    assert.equal((await info()).generationRequests, beforeExpired)
    await button("清除选择").click()
    await send("做一张订单表")
    await button("付款日").waitFor()
    await send("按付款日选表")
    await option.click()
    await send()
    await page.getByText("要怎么整理？", { exact: true }).waitFor()
    await send("列出可选条件")
    await button("按编号").waitFor()
    const mixed = requests.at(-1).continuation
    assert.equal(mixed.goal, "做一张订单表")
    assert.equal(mixed.clarification, "按付款日选表")
    assert.ok(mixed.objectRef)
    await button("清除选择").click()
    await send("列出这些表")
    await page.getByRole("button", { name: /^选择 验收目录 · dataset_/ }).first().click()
    await send("做一张订单表")
    await button("付款日").click()
    const manual = requests.at(-1).continuation.objectRef
    assert.ok(manual)
    await send()
    await page.getByText("需要多长时间范围？").waitFor()
    const afterManual = requests.at(-1).continuation
    assert.ok(afterManual.choicesRef)
    assert.deepEqual(afterManual, {
        goal: "做一张订单表", objectRef: manual,
        choices: [{ label: "付款日" }, { label: "下单日" }], choicesRef: afterManual.choicesRef,
    })
    await button("清除选择").click()
    await checkModelChange(page, { serviceId, prompt, button, requests, send })
    await send("列出这些表")
    await button("下一页").waitFor()
    assert.equal(requests.at(-1).continuation, undefined)
    const prior = (await info()).generationRequests
    await button("下一页").click()
    await cell("records").waitFor()
    await button("展开 验收目录 · records").click()
    await cell("status").waitFor()
    await button("返回上一页").click()
    await cell("records").waitFor()
    await button("返回上一页").click()
    await button("下一页").waitFor()
    assert.equal(pages.length, 2)
    assert.equal(prior, (await info()).generationRequests)
    assert.equal(await prompt.inputValue(), "")
    await page.getByRole("group", { name: "我的提问" }).filter({ hasText: "列出这些表" }).waitFor()
    await send("再看下一页")
    await cell("records").waitFor()
    assert.ok(requests.at(-1).continuation.pageRef)
    assert.equal((await info()).generationRequests, prior + 2)
    await page.route(origin + "/api/assistant/evidence-page", (route) => route.continue({
        postData: JSON.stringify({ ...route.request().postDataJSON(), pageRef: "expired" }),
    }), { times: 1 })
    await button("展开 验收目录 · records").click()
    await page.getByRole("alert").filter({ hasText: "结果已失效" }).waitFor()
    assert.equal(await cell("records").count(), 0)
    const searchGoal = "查找未命中的记录列表"
    await send(searchGoal)
    await page.getByText(/没有找到与关键词直接匹配的表/).waitFor()
    assert.equal(await prompt.inputValue(), "")
    await prompt.fill("保留我的补充")
    await page.getByRole("button", { name: /^选择 验收目录 · dataset_/ }).first().click()
    assert.equal(await prompt.inputValue(), "保留我的补充")
    await prompt.fill("")
    await button("下一页").click()
    await button("选择 验收目录 · records").click()
    assert.equal(await prompt.inputValue(), searchGoal)
    await send()
    await page.getByRole("region", { name: "已确认的记录列表", exact: true }).waitFor()
    assert.equal(requests.at(-1).instruction, searchGoal)
    assert.equal(requests.at(-1).continuation.goal, searchGoal)
    assert.ok(requests.at(-1).continuation.objectRef)
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收目录").check()
    await button("确认选择").click()
    await send("列出这些表")
    await button("下一页").click()
    await button("选择 验收目录 · records").click()
    assert.equal(await prompt.inputValue(), "")
    await button("返回上一页").click()
    await page.getByText("已选择 验收目录 · records", { exact: true }).waitFor()
    await prompt.fill("用选定的表创建工作台")
    await page.getByLabel("生成模型", { exact: true }).selectOption("settings")
    await button("返回工作台").click()
    assert.equal(await prompt.inputValue(), "用选定的表创建工作台")
    assert.equal(requests.at(-1).instruction, "列出这些表")
    await send()
    await button("打开实时预览").waitFor()
    assert.deepEqual(Object.keys(requests.at(-1).continuation), ["objectRef"])
    assert.ok(requests.at(-1).continuation.objectRef, "Use the selected table without replaying a completed schema request")
    // A prose answer plus a signed catalog page must not combine incompatible continuation hints.
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 验收目录").check()
    await button("确认选择").click()
    await send("做一张订单表")
    await button("付款日").waitFor()
    await page.route(origin + "/api/assistant/turns", async route => {
        const response = await route.fetch()
        const body = await response.json()
        body.blocks.push({ kind: "text", text: "目录已就绪", refs: [] })
        await route.fulfill({ response, json: body })
    }, { times: 1 })
    await send("列出这些表")
    await page.getByText("目录已就绪").waitFor()
    await send("再看下一页")
    await cell("records").waitFor()
    const paged = requests.at(-1).continuation
    assert.ok(paged.pageRef)
    assert.equal(paged.goal, "做一张订单表")
    assert.equal(paged.previousInstruction, undefined)
    return { turns: requests.length, pages: pages.length }
}
