import assert from "node:assert/strict"

export default async function communityCancel(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const blockInstruction = "验收取消正在运行的生成"
    await page.addInitScript((instruction) => {
        const fetch = window.fetch.bind(window)
        window.generationSignals = []
        window.fetch = (input, options) => {
            if (String(input).endsWith("/api/ai/generate") && JSON.parse(options.body).instruction === instruction) {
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
        await button("选择数据源").click()
        await page.getByLabel("选择 验收测试库").check()
        await button("确认选择").click()
        await button("开始构建工作台").click()
    }
    const leaveGeneration = async (index) => {
        await page.waitForFunction((i) => window.generationSignals.length === i + 1, index)
        await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.dismiss()), button("数据源").click()])
        assert.equal(await page.evaluate((i) => window.generationSignals[i]?.aborted, index), false)
        await Promise.all([page.waitForEvent("dialog").then((dialog) => dialog.accept()), button("数据源").click()])
        await page.waitForFunction((i) => window.generationSignals[i]?.aborted, index)
    }

    await openCreation(blockInstruction)
    await leaveGeneration(0)
    await openCreation("查看记录")
    const aside = page.getByRole("complementary", { name: "AI 工作台助手" })
    await aside.getByLabel("描述工作台需求").fill(blockInstruction)
    await button("生成修改").click()
    await leaveGeneration(1)

    const form = page.locator("form").filter({ has: page.getByRole("heading", { name: "连接数据库" }) })
    await form.getByLabel("名称", { exact: true }).fill("保留的连接草稿")
    await button("导入本地文件").click()
    const dialog = page.getByRole("dialog")
    await dialog.locator('input[type="file"]').setInputFiles({ name: "orders.csv", mimeType: "text/csv", buffer: Buffer.from("id,name\n1,一\n") })
    await dialog.getByRole("button", { name: "确认导入" }).click()
    await page.getByText("已导入 1 张表。", { exact: true }).waitFor()
    assert.equal(await form.getByLabel("名称", { exact: true }).inputValue(), "保留的连接草稿")
}
