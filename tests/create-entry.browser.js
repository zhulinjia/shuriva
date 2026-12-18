import assert from "node:assert/strict"

async function checkConnectionForm(page) {
    const dialog = page.getByRole("dialog", { name: "添加数据源" })
    const engine = dialog.getByRole("combobox", { name: "类型", exact: true })
    const port = dialog.getByLabel("端口")
    const schema = dialog.getByLabel("Schema")
    const submit = dialog.getByRole("button", { name: "测试并添加" })
    assert.equal(await dialog.getByRole("button", { name: /导入文件|导入 CSV 或 Excel/ }).count(), 0)
    assert.deepEqual(await engine.locator("option").allTextContents(), [
        "SQLite", "PostgreSQL", "MySQL", "文件（CSV / Excel）", "REST API", "GraphQL",
    ])
    assert.ok(await dialog.getByLabel("服务器上的数据库文件路径").getAttribute("placeholder"))
    await engine.selectOption("postgresql")
    assert.equal(await schema.inputValue(), "public")
    assert.equal(await port.inputValue(), "5432")
    for (const label of ["名称", "主机", "端口", "数据库", "Schema", "用户名", "密码"]) {
        assert.ok(await dialog.getByLabel(label, { exact: true }).getAttribute("placeholder"), label)
    }
    for (const [width, height] of [
        [732, 640],
        [375, 667],
        [360, 640],
        [320, 320],
    ]) {
        await page.setViewportSize({ width, height })
        await dialog.screenshot({ path: `.playwright-cli/create-database-${width}.png`, animations: "disabled" })
        assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
        assert.ok(
            await submit.evaluate((button) => {
                const rect = button.getBoundingClientRect()
                return rect.bottom <= innerHeight && button.contains(document.elementFromPoint(rect.x + 8, rect.y + 8))
            }),
            "Submit must stay in view",
        )
        if (width > 320) {
            assert.ok(
                await dialog
                    .locator("fieldset")
                    .evaluate((fields) => fields.parentElement.scrollHeight <= fields.parentElement.clientHeight + 1),
            )
        }
    }
    const tls = dialog.getByRole("checkbox", { name: "使用 TLS 并校验证书" })
    await tls.check()
    assert.ok(await tls.isChecked())
    assert.ok(await submit.evaluate((button) => button.getBoundingClientRect().bottom <= innerHeight))
    await page.setViewportSize({ width: 375, height: 667 })
    await engine.selectOption("mysql")
    assert.equal(await port.inputValue(), "3306")
    assert.equal(await schema.count(), 0)
    await dialog.getByLabel("数据库", { exact: true }).fill("orders")
    await engine.selectOption("file")
    assert.equal(await dialog.getByLabel("选择文件").getAttribute("accept"), ".csv,.xlsx")
    assert.equal(await dialog.getByLabel("密码", { exact: true }).count(), 0)
    await dialog.getByRole("button", { name: "取消" }).click()
    assert.equal(await dialog.getByLabel("数据库", { exact: true }).inputValue(), "orders")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
}

async function checkDelayedSourceCreation(page, origin, path) {
    const dialog = page.getByRole("dialog")
    const url = origin + "/api/datasources"
    const oldList = Promise.withResolvers()
    const creation = Promise.withResolvers()
    await page.route(
        url,
        async (route) => {
            const response = await route.fetch()
            await oldList.promise
            await route.fulfill({ response })
        },
        { times: 1 },
    )
    try {
        await page.getByRole("button", { name: /已选择 1 个数据源/ }).click()
        await dialog.getByText("正在核对数据源…").waitFor()
        await dialog.getByRole("button", { name: "添加数据源" }).click()
        await dialog.getByLabel("名称", { exact: true }).fill("新增记录库")
        await dialog.getByLabel("服务器上的数据库文件路径").fill(path)
        await page.route(
            url,
            async (route) => {
                await creation.promise
                await route.continue()
            },
            { times: 1 },
        )
        await dialog.getByRole("button", { name: "测试并添加" }).click()
        await dialog.getByText("正在连接…").waitFor()
        await page.keyboard.press("Escape")
        assert.ok(await dialog.getByRole("combobox", { name: "类型" }).isDisabled())
        creation.resolve()
        await dialog.getByLabel("选择 新增记录库").waitFor()
        assert.ok(await dialog.getByLabel("选择 临时记录库").isChecked())
        assert.equal(await dialog.getByLabel("选择 新增记录库").isChecked(), false)
        await dialog.getByRole("button", { name: "确认选择" }).click()
    } finally {
        creation.resolve()
        oldList.resolve()
    }
}

async function checkModelSetup(page, dialog) {
    const button = (name) => dialog.getByRole("button", { name, exact: true })
    const key = dialog.getByLabel("API 密钥", { exact: true })
    const model = dialog.getByRole("combobox", { name: "默认模型" })
    for (const [width, height] of [
        [1076, 600],
        [320, 568],
        [375, 667],
    ]) {
        await page.setViewportSize({ width, height })
        await dialog.screenshot({ path: `.playwright-cli/create-model-${width}.png`, animations: "disabled" })
        assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
        for (const control of [model, button("管理模型"), button("测试连接"), button("保存配置")]) {
            assert.ok(
                await control.evaluate((element) => {
                    const { left, top, right, bottom } = element.getBoundingClientRect()
                    return bottom <= innerHeight && element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
                }),
                `The default model and actions should be in view at ${width}px`,
            )
        }
    }
    await button("测试连接").click()
    await dialog.getByText("请填写 API 密钥。").waitFor()
    await key.fill("unsaved-fixture-key")
    const type = dialog.getByLabel("服务类型", { exact: true })
    await type.selectOption("openai")
    assert.equal(await key.inputValue(), "")
    await model.selectOption({ index: 1 })
    const selection = await model.inputValue()
    await button("管理模型").click()
    await dialog.getByRole("group", { name: "模型 GPT-5.4", exact: true }).getByText("默认模型").waitFor()
    await button("添加模型").click()
    await button("收起").click()
    assert.deepEqual(await model.locator("option").allTextContents(), ["GPT-5.4 mini", "GPT-5.4"])
    await button("保存配置").click()
    await dialog.getByText("请填写 API 模型 ID。").waitFor()
    await dialog.locator("input[name='models.2.id']:focus").waitFor()
    const label = dialog.getByLabel("显示名称", { exact: true }).last()
    await label.fill("   ")
    await dialog.getByLabel("API 模型 ID", { exact: true }).last().fill("fixture-model")
    await button("收起").click()
    assert.equal(await model.locator("option").last().textContent(), "fixture-model")
    await button("管理模型").click()
    await label.fill("验收模型")
    await button("移除模型 验收模型").click()
    await button("收起").click()
    assert.equal(await model.inputValue(), selection)
    await type.selectOption("anthropic")
    assert.match(await dialog.getByLabel("服务地址").inputValue(), /anthropic/)
    await type.selectOption("deepseek")
    assert.equal(await key.inputValue(), "")
}

export default async function createEntry(page, origin) {
    page.setDefaultTimeout(12_000)
    const button = (name) => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const entry = page.getByRole("region", { name: "描述你想完成的业务任务" })
    const requests = []
    const confirmations = []
    page.on("dialog", async (popup) => {
        if (popup.type() === "confirm") confirmations.push(popup.message())
        await popup.accept()
    })
    page.on("request", (request) => {
        if (request.url() === origin + "/api/assistant/turns") requests.push(request.postDataJSON())
    })
    async function checkWidth(width, target) {
        await page.setViewportSize({ width, height: 800 })
        const overflow = await target.evaluate((element) =>
            Math.max(document.documentElement.scrollWidth - innerWidth, element.scrollWidth - element.clientWidth),
        )
        assert.ok(overflow <= 1, `Layout overflows by ${overflow}px at ${width}px`)
    }
    const loggedIn = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { username: "admin", password: "shuriva" },
    })
    assert.ok(loggedIn.ok())
    const info = await (await page.request.get(origin + "/test-info")).json()
    const providersUrl = origin + "/api/settings/ai/providers"
    const empty = { activeServiceId: null, providers: [] }
    // Simulate first-run setup without changing the fixture's local model endpoint.
    await page.route(origin + "/api/datasources", (route) => route.fulfill({ json: [] }), { times: 1 })
    const saving = Promise.withResolvers()
    await page.route(providersUrl, async (route) => {
        const save = route.request().method() === "PUT"
        if (!save) return route.fulfill({ json: empty })
        await saving.promise
        await route.continue()
    })
    await page.goto(origin)
    await page.locator("#main-content").getByRole("button", { name: "创建工作台", exact: true }).first().click()
    await button("添加数据源").waitFor()
    await button("配置模型").waitFor()
    assert.equal(await entry.getByRole("combobox").count(), 0)
    await checkWidth(1280, entry)
    await page.screenshot({ path: ".playwright-cli/create-entry-empty.png", fullPage: true })
    await button("发送").click()
    assert.ok(await prompt.evaluate((input) => input === document.activeElement && input.getAttribute("aria-invalid") === "true"))
    const instruction = "查看记录"
    await prompt.fill(instruction)
    await checkWidth(375, entry)
    await button("添加数据源").click()
    await dialog.getByRole("combobox", { name: "类型" }).waitFor()
    await checkWidth(375, dialog)
    await checkConnectionForm(page)
    assert.deepEqual(confirmations, [])
    assert.equal(await prompt.inputValue(), instruction)
    await button("添加数据源").click()
    await dialog.getByLabel("名称", { exact: true }).fill("临时记录库")
    await dialog.getByLabel("服务器上的数据库文件路径").fill(info.path)
    await button("测试并添加").click()
    const source = dialog.getByLabel("选择 临时记录库")
    await source.check()
    await dialog.getByRole("button", { name: "添加数据源" }).click()
    await dialog.getByRole("combobox", { name: "类型" }).waitFor()
    await page.keyboard.press("Escape")
    assert.equal(await source.isChecked(), true, "A detour to add a source must retain pending choices")
    await button("确认选择").click()
    await checkDelayedSourceCreation(page, origin, info.path)
    await button("发送").click()
    await dialog.getByText("配置生成模型").waitFor()
    await checkModelSetup(page, dialog)
    await checkWidth(375, dialog)
    await page.screenshot({ path: ".playwright-cli/create-entry-setup.png", animations: "disabled" })
    await dialog.getByLabel("API 密钥", { exact: true }).fill("test-unsaved")
    await button("返回工作台").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(confirmations, [])
    await button("配置模型").click()
    assert.equal(await dialog.getByLabel("API 密钥", { exact: true }).inputValue(), "")
    await dialog.getByLabel("服务类型", { exact: true }).selectOption("custom")
    await dialog.getByLabel("服务名称", { exact: true }).fill("本地测试")
    await dialog.getByLabel("服务地址").fill(info.provider)
    await dialog.getByLabel("API 密钥", { exact: true }).fill("test-only-key")
    await dialog.getByLabel("显示名称", { exact: true }).first().fill("test-model")
    await dialog.getByLabel("API 模型 ID", { exact: true }).first().fill("test-model")
    await button("测试连接").click()
    await dialog.getByText("连接成功", { exact: true }).waitFor()
    try {
        await button("保存配置").click()
        await dialog.getByText("正在保存配置…").waitFor()
        await page.keyboard.press("Escape")
        assert.ok(await button("返回工作台").isDisabled())
    } finally {
        saving.resolve()
    }
    await dialog.getByText("配置已保存。", { exact: true }).waitFor()
    await page.unroute(providersUrl)
    await button("返回工作台").click()
    assert.equal(await prompt.inputValue(), instruction)
    assert.equal(requests.length, 0, "Setup must never implicitly submit a generation request")
    await entry.getByRole("combobox", { name: "生成模型" }).waitFor()
    await entry.getByText("临时记录库").waitFor()
    assert.match(await entry.locator("option:checked").innerText(), /^默认 · test-model/)
    for (const width of [320, 390, 768, 1024, 1280]) {
        await checkWidth(width, entry)
        const controls = [
            entry.getByRole("button", { name: /已选择 1 个数据源/ }),
            entry.getByRole("combobox", { name: "生成模型" }),
            button("发送"),
        ]
        const [sourceBox, modelBox, sendBox] = await Promise.all(controls.map(control => control.boundingBox()))
        const center = box => box.y + box.height / 2
        assert.ok(Math.abs(center(sourceBox) - center(sendBox)) < 2 && Math.abs(center(modelBox) - center(sendBox)) < 2,
            "Source, model and send should share a row at " + width)
        assert.ok(sourceBox.x + sourceBox.width <= modelBox.x && modelBox.x + modelBox.width <= sendBox.x)
        assert.equal(await button("SQL").count(), 0)
        if (width === 390 || width === 1280) await page.screenshot({ path: `.playwright-cli/create-entry-${width}.png`, fullPage: true })
    }
    await prompt.press("Enter")
    await page.getByRole("heading", { name: "记录工作台", exact: true }).waitFor()
    assert.equal(requests.length, 1)
    const directory = await (await page.request.get(providersUrl)).json()
    const profile = directory.providers.find((profile) => profile.serviceId === directory.activeServiceId)
    assert.deepEqual(requests[0].aiModel, { serviceRevision: profile.revision, provider: "custom", serviceId: profile.serviceId, modelId: "test-model" })
    const sources = await (await page.request.get(origin + "/api/datasources")).json()
    assert.deepEqual(requests[0].datasourceIds, [sources.find((item) => item.name === "临时记录库").id])
    assert.equal(requests[0].instruction, instruction)

    // A failed list request must not fall through to an unverified default or discard the prompt.
    await page.route(providersUrl, (route) => route.fulfill({ status: 503, json: { error: "测试读取失败" } }), { times: 1 })
    await page.goto(origin + "/community?workspace=new")
    await button("重试读取模型").waitFor()
    await prompt.fill(instruction)
    await button("选择数据源").click()
    await dialog.getByLabel("选择 临时记录库").check()
    await button("确认选择").click()
    await button("发送").click()
    const warning = entry.getByText(/模型列表读取失败/)
    await warning.waitFor()
    await button("重试读取模型").click()
    await entry.getByRole("combobox", { name: "生成模型" }).waitFor()
    assert.equal(await warning.count(), 0)
    assert.equal(await prompt.inputValue(), instruction)
    assert.equal(requests.length, 1)
}
