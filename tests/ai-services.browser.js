import assert from "node:assert/strict"

async function activateDuringRefresh(page, origin, button, edit, name) {
    const url = origin + "/api/settings/ai/providers"
    await button("我的工作台").click()
    await page.getByRole("heading", { name: "我的工作台", exact: true }).waitFor()
    await page.clock.setFixedTime(new Date(Date.now() + 90_000))
    const release = Promise.withResolvers()
    const started = page.waitForRequest(url)
    await page.route(
        url,
        async (route) => {
            const response = await route.fetch()
            await release.promise
            await route.fulfill({ response })
        },
        { times: 1 },
    )
    try {
        await button("模型服务").click()
        await started
        await edit(name)
        await button("设为当前使用").click()
        await page.getByText("已切换当前使用的服务。").waitFor()
        const finished = page.waitForResponse(url)
        release.resolve()
        await (await finished).finished()
        await button("返回服务列表").click()
        await page.getByRole("listitem").filter({ hasText: name }).getByText("当前使用").waitFor()
    } finally {
        release.resolve()
    }
}

async function checkDisplayedRevision(page, origin, { button, field, headers, original, added, seen }) {
    const endpoint = origin + "/api/settings/ai/providers"
    const chooser = field("生成模型")
    const explicit = JSON.stringify({ provider: "custom", serviceId: original.serviceId, modelId: "test-model" })
    const refresh = async () => {
        await button("收起 AI").click()
        await button("展开 AI").waitFor()
        const now = await page.evaluate(() => Date.now())
        await page.clock.setFixedTime(new Date(now + 90_000))
        const directory = page.waitForResponse((response) => response.url() === endpoint && response.request().method() === "GET")
        await button("展开 AI").click()
        const response = await directory
        assert.ok(response.ok())
        return response.json()
    }
    const activate = async (service) => {
        const changed = await page.request.post(origin + "/api/settings/ai/active", {
            headers, data: { provider: service.provider, serviceId: service.serviceId },
        })
        assert.ok(changed.ok())
        const directory = await refresh()
        assert.equal(directory.activeServiceId, service.serviceId)
        await chooser.locator('option[value=""]').filter({ hasText: service.serviceName }).waitFor({ state: "attached" })
    }
    const expectReselection = async () => {
        await chooser.locator('option[value="reselect"]').waitFor({ state: "attached" })
        assert.equal(await chooser.inputValue(), "reselect")
        assert.ok(await button("发送").isDisabled())
        assert.equal(await field("描述工作台需求").inputValue(), "修改标题")
        assert.equal(seen.length, 2)
    }

    await field("描述工作台需求").fill("修改标题")
    // Selecting a named model explicitly keeps it pinned, even when a different service becomes the default.
    await refresh()
    await chooser.locator('option[value=""]').filter({ hasText: original.serviceName }).waitFor({ state: "attached" })
    await activate(added)
    assert.equal(await chooser.inputValue(), explicit)
    await chooser.selectOption("")
    await activate(original)
    await expectReselection()

    // Rotate the fixture credential on the same service, without changing the selectable model ID.
    await chooser.selectOption(explicit)
    const { provider, serviceId, serviceName, baseUrl, models, defaultModel } = original
    let revision = original.revision
    for (const apiKey of ["temporary-fixture-key", "test-only-key"]) {
        const rotated = await page.request.put(endpoint, {
            headers, data: { provider, serviceId, serviceName, revision, baseUrl, models, defaultModel, apiKey },
        })
        assert.ok(rotated.ok())
        const directory = await refresh()
        const updated = directory.providers.find((entry) => entry.serviceId === serviceId)
        assert.ok(updated.revision > revision)
        revision = updated.revision
        await expectReselection()
        await chooser.selectOption("")
    }
    await chooser.selectOption(explicit)
    const saving = page.waitForResponse((r) => r.url().startsWith(origin + "/api/workspaces/") && r.request().method() === "PUT")
    await button("发送").click()
    assert.ok((await saving).ok())
    await page.getByRole("heading", { name: "已修改的记录", exact: true }).waitFor()
    await page.getByText("已自动保存", { exact: true }).waitFor()
    assert.deepEqual(seen[2], { provider, serviceId, modelId: "test-model", serviceRevision: revision })
}

export default async function aiServices(page, origin) {
    page.setDefaultTimeout(12000)
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const { provider: baseUrl } = await (await page.request.get(origin + "/test-info")).json()
    const read = async () => (await page.request.get(origin + "/api/settings/ai/providers")).json()
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const field = (name) => page.getByLabel(name, { exact: true })
    const serviceName = field("服务名称")
    const key = field("API 密钥")
    const save = async () => {
        await button("保存配置").click()
        await page.getByText("配置已保存。", { exact: true }).waitFor()
        assert.equal(await key.inputValue(), "")
    }
    await page.goto(origin + "/community")
    await button("模型服务").click()
    const list = page.getByRole("region", { name: "模型服务" })
    await list.waitFor()
    const original = (await read()).providers.find((item) => item.configured)
    const edit = (name) => button(`编辑 ${name} 配置`).click()
    const back = () => button("返回服务列表").click()
    const seen = []
    page.on("request", (request) => {
        if (request.url() === origin + "/api/assistant/turns") seen.push(request.postDataJSON().aiModel)
    })
    await button("添加服务").click()
    await field("服务类型").selectOption("custom")
    await field("服务地址").fill(baseUrl)
    await field("显示名称").fill("test-model")
    await field("API 模型 ID").fill("test-model")
    await serviceName.fill("订单分析")
    await key.fill("temporary-test-only")
    await back()
    await edit("订单分析")
    assert.equal(await field("服务类型").inputValue(), "custom")
    assert.equal(await field("服务地址").inputValue(), baseUrl)
    assert.equal(await field("API 模型 ID").inputValue(), "test-model")
    assert.equal(await key.inputValue(), "")
    await button("测试连接").click()
    await page.getByText("请填写 API 密钥。").waitFor()
    await key.fill("test-only-key")
    await serviceName.fill(original.serviceName)
    await button("保存配置").click()
    await page.getByText("服务名称已存在，请换一个名称。").waitFor()
    await serviceName.fill("订单分析")
    await save()
    await back()
    const state = await read()
    const added = state.providers.find((item) => item.serviceName === "订单分析")
    assert.ok(added?.serviceId && added.serviceId !== original.serviceId)
    assert.equal(added.provider, original.provider)
    assert.equal(state.activeServiceId, original.serviceId)
    assert.equal(added.defaultModel, original.defaultModel)
    assert.equal(JSON.stringify(state).includes("test-only-key"), false)
    await list.screenshot({ path: ".playwright-cli/model-services.png", animations: "disabled" })
    await edit(added.serviceName)
    assert.ok(await field("服务类型").isDisabled())
    await serviceName.fill("客户分析")
    await key.fill("unsaved-test-key")
    await back()
    await list.getByText("有未保存的修改").waitFor()
    await edit(added.serviceName)
    assert.equal(await serviceName.inputValue(), "客户分析")
    assert.equal(await key.inputValue(), "")
    await save()
    const updatedService = (await read()).providers.find((item) => item.serviceId === added.serviceId)
    await activateDuringRefresh(page, origin, button, edit, "客户分析")
    await page.reload()
    await list.getByRole("listitem").filter({ hasText: "客户分析" }).getByText("当前使用").waitFor()
    await page.goto(origin + "/community?workspace=new")
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    await prompt.fill("查看记录")
    const chooser = field("生成模型")
    await chooser.locator('option[value=""]').filter({ hasText: "客户分析" }).waitFor({ state: "attached" })
    await chooser.selectOption("settings")
    await page.setViewportSize({ width: 360, height: 667 })
    await edit("客户分析")
    await page.getByRole("dialog").screenshot({ path: ".playwright-cli/model-services-mobile.png", animations: "disabled" })
    await back()
    await button("返回工作台").click()
    assert.equal(await prompt.inputValue(), "查看记录")
    assert.equal(await chooser.inputValue(), "")
    await page.setViewportSize({ width: 1240, height: 800 })
    await button("选择数据源").click()
    await field("选择 验收测试库").check()
    await button("确认选择").click()
    // Another session changes the default after this page displayed the chosen service.
    const changed = await page.request.post(origin + "/api/settings/ai/active", {
        headers,
        data: { provider: original.provider, serviceId: original.serviceId },
    })
    assert.ok(changed.ok())
    await button("发送").click()
    await page.getByRole("heading", { name: "记录工作台", exact: true }).waitFor()
    assert.deepEqual(seen[0], { serviceRevision: updatedService.revision, provider: "custom", serviceId: added.serviceId, modelId: "test-model" })
    assert.equal(JSON.parse(await chooser.inputValue()).serviceId, added.serviceId)
    await chooser.selectOption(JSON.stringify({ provider: "custom", serviceId: original.serviceId, modelId: "test-model" }))
    await field("描述工作台需求").fill("增加图表")
    await button("发送").click()
    await page.getByRole("dialog", { name: "确认工作台变更" }).getByRole("button", { name: "确认并保存" }).click()
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await page.getByText("各状态记录数", { exact: true }).waitFor()
    assert.deepEqual(seen[1], { serviceRevision: original.revision, provider: "custom", serviceId: original.serviceId, modelId: "test-model" })
    await checkDisplayedRevision(page, origin, { button, field, headers, original, added: updatedService, seen })
}
