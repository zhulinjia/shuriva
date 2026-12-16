import assert from "node:assert/strict"

export default async function communityCancel(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const blockInstruction = "验收取消正在运行的生成"
    await page.setViewportSize({ width: 1440, height: 600 })
    await page.addInitScript((instruction) => {
        localStorage.setItem("shuriva-ai-sidebar-width", "300")
        const fetch = window.fetch.bind(window)
        window.generationSignals = []
        window.fetch = (input, options) => {
            if (String(input).endsWith("/api/assistant/turns") && JSON.parse(options.body).instruction === instruction) {
                const signal = options.signal
                window.generationSignals.push(signal)
                return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))
            }
            return fetch(input, options)
        }
    }, blockInstruction)
    await page.goto(origin)
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("heading", { name: "我的工作台" }).waitFor()
    const openCreation = async (instruction) => {
        await button("创建工作台").click()
        await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill(instruction)
        await page.getByRole("button", { name: /^(选择数据源|已选择 1 个数据源，验收测试库)/ }).click()
        await page.getByLabel("选择 验收测试库").check()
        await button("确认选择").click()
        await button("发送").click()
    }
    const leaveGeneration = async (index, hasDraft) => {
        await page.waitForFunction((i) => window.generationSignals.length === i + 1, index)
        await button("数据源").click()
        if (hasDraft) {
            await button("继续编辑").click()
            assert.equal(await page.evaluate((i) => window.generationSignals[i]?.aborted, index), false)
            await button("数据源").click()
            await button("放弃并离开").click()
        }
        await page.waitForFunction((i) => window.generationSignals[i]?.aborted, index)
    }

    await openCreation(blockInstruction)
    await leaveGeneration(0, false)
    await openCreation("查看记录")
    const aside = page.getByRole("complementary", { name: "AI 工作台助手" })
    const input = aside.getByLabel("描述工作台需求")
    const chooser = aside.getByRole("combobox", { name: "生成模型" })
    const info = button("AI 可用范围与操作说明")
    async function checkActions(action) {
        await button(action).waitFor()
        const [model, help, submit, field, panel] = await Promise.all(
            [chooser, info, button(action), input, aside].map((item) => item.boundingBox()),
        )
        const center = (box) => box.y + box.height / 2
        assert.ok(field.y + field.height <= model.y, "Model and actions should be below the message")
        assert.ok(Math.abs(center(model) - center(help)) <= 1 && Math.abs(center(model) - center(submit)) <= 1)
        assert.ok(model.width > 100 && model.x + model.width <= help.x && help.x + help.width <= submit.x)
        assert.ok(submit.x + submit.width <= panel.x + panel.width && submit.y + submit.height <= panel.y + panel.height)
        assert.ok(await aside.locator("form").evaluate((form) => form.scrollWidth <= form.clientWidth && form.offsetHeight < 136))
        return submit
    }
    await input.fill(blockInstruction)
    assert.equal((await aside.boundingBox()).width, 300)
    const before = await checkActions("发送")
    await info.click()
    await page.getByText("AI 可用范围 · 不发送查询记录", { exact: true }).waitFor()
    await page.keyboard.press("Escape")
    await page.getByText("AI 可用范围 · 不发送查询记录", { exact: true }).waitFor({ state: "hidden" })
    await button("发送").click()
    assert.deepEqual(await checkActions("取消请求"), before)
    assert.equal(await aside.getByRole("button", { name: "发送", exact: true }).count(), 0)
    await button("取消请求").click()
    await page.waitForFunction(() => window.generationSignals[1]?.aborted)
    assert.equal(await input.inputValue(), blockInstruction)
    await page.setViewportSize({ width: 320, height: 620 })
    await input.focus()
    await chooser.waitFor()
    await checkActions("发送")
    await page.setViewportSize({ width: 1440, height: 600 })
    await button("发送").click()
    await leaveGeneration(2, true)

    await button("添加数据源").click()
    const form = page.getByRole("form", { name: "添加数据源" })
    await form.getByLabel("名称", { exact: true }).fill("保留的连接草稿")
    await form.getByLabel("类型").selectOption("file")
    await form.getByLabel("选择文件").setInputFiles({ name: "orders.csv", mimeType: "text/csv", buffer: Buffer.from("id,name\n1,一\n") })
    await form.getByRole("button", { name: "确认导入" }).click()
    await page.getByText("已导入 1 张表。", { exact: true }).waitFor()
    await button("添加数据源").click()
    assert.equal(await form.getByLabel("名称", { exact: true }).inputValue(), "保留的连接草稿")
}
