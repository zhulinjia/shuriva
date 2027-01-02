import assert from "node:assert/strict"
import { checkMainNavigation, openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

export default async function communityNavigation(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const prompt = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
    const instruction = page.getByLabel("描述工作台需求", { exact: true })
    const dialog = page.getByRole("dialog")
    const turns = []
    page.on("request", request => {
        if (request.url() === origin + "/api/assistant/turns") turns.push(request.postDataJSON())
    })
    const native = []
    page.on("dialog", async (popup) => {
        native.push(popup.message())
        await popup.dismiss()
    })
    async function checkUnload(expected) {
        const blocked = await page.evaluate(async () => {
            for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
            return !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))
        })
        assert.equal(blocked, expected, "Unexpected refresh protection at " + page.url())
    }
    async function login() {
        await page.getByLabel("管理员账号").fill("admin")
        await page.getByLabel("密码", { exact: true }).fill("shuriva")
        await button("登录").click()
    }
    async function roundTrip(text) {
        await checkUnload(false)
        await button("数据源").click()
        await page.getByRole("heading", { name: "数据源", exact: true }).waitFor()
        assert.equal(await dialog.count(), 0)
        assert.deepEqual(await checkMainNavigation(page, "数据源"), positions)
        await page.goBack()
        assert.equal(await prompt.inputValue(), text)
    }
    async function build(resumed = false) {
        if (resumed) await page.getByRole("button", { name: /已选择 1 个数据源，验收测试库/ }).click()
        else await button("选择数据源").click()
        if (resumed) {
            await page.getByText("已选 1 个", { exact: true }).waitFor()
            assert.ok(await page.getByLabel("选择 验收测试库").isChecked())
        }
        await page.getByLabel("选择 验收测试库").check()
        await button("确认选择").click()
        await button("发送").click()
    }

    await page.goto(origin + "/community?workspace=new")
    await login()
    await page.getByRole("button", { name: /订阅分析/ }).click()
    const positions = await checkMainNavigation(page, "我的工作台")
    const example = await prompt.inputValue()
    assert.match(example, /订阅状态和到期日期区间/)
    await roundTrip(example)
    await prompt.fill("尚未生成的普通文字")
    const orders = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
    for (const [name, text] of [
        ["订单管理", orders],
        ["订单管理", orders],
        ["客户管理", "创建一个客户管理工作台，可以按姓名搜索客户，点击一行查看客户详情。"],
    ]) {
        await button(name).click()
        assert.equal(await prompt.inputValue(), text)
        assert.ok(await prompt.evaluate(el => el === document.activeElement))
        assert.equal(await page.getByRole("button", { name: /^(追加到末尾|替换原文|取消|撤销示例)$/ }).count(), 0)
    }
    await prompt.fill("尚未生成的普通文字")
    await roundTrip("尚未生成的普通文字")
    await page.route(
        "**/api/assistant/turns",
        (route) =>
            route.fulfill({
                status: 502,
                json: { error: "测试助手故障" },
            }),
        { times: 1 },
    )
    await build()
    await page.getByText(/当前输入已保留/).waitFor()
    await roundTrip("尚未生成的普通文字")
    await prompt.fill("查看记录")
    // A newly created workspace already contains unsaved work while the editor chunk is in flight.
    const editor = Promise.withResolvers()
    await page.route("**/assets/workspace-editor-*.js", async route => {
        await editor.promise
        await route.abort("failed")
    }, { times: 1 })
    try {
        const response = page.waitForResponse(origin + "/api/assistant/turns")
        await build(true)
        const generated = await (await response).json()
        await page.getByText("正在加载工作台编辑器…", { exact: true }).waitFor()
        const reload = await page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent("pagehide"))
            const stored = sessionStorage.getItem("shuriva.tab-dialogues")
            window.dispatchEvent(new PageTransitionEvent("pageshow"))
            return JSON.parse(stored)
        })
        assert.ok(generated.dialogueRef)
        assert.equal(reload[0].thread.conversationId, turns.at(-1).conversationId)
        assert.equal(reload[0].thread.dialogueRef, generated.dialogueRef)
        assert.doesNotMatch(JSON.stringify(reload), /查看记录|记录工作台/)
        await checkUnload(true)
        await button("数据源").click()
        await dialog.getByRole("button", { name: "继续编辑" }).click()
        await dialog.waitFor({ state: "hidden" })
    } finally {
        editor.resolve()
    }
    await button("重新加载编辑器").waitFor()
    await checkUnload(true)
    await button("重新加载编辑器").click()
    await button("保存工作台").waitFor()
    await page.getByRole("cell").first().waitFor()
    await checkUnload(true)
    await button("退出登录").click()
    await dialog.getByRole("button", { name: "放弃并退出" }).waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    await button("返回工作台列表").click()
    await dialog.getByRole("button", { name: "继续编辑" }).click()
    await instruction.fill("保留未发送的指令")
    const hold = Promise.withResolvers()
    const started = Promise.withResolvers()
    let saves = 0
    await page.route("**/api/workspaces", async (route) => {
        if (route.request().method() !== "POST") return route.continue()
        saves++
        started.resolve()
        await hold.promise
        await route.continue()
    })
    await button("保存工作台").click()
    try {
        await started.promise
        await page.getByRole("status").filter({ hasText: "保存中…" }).waitFor()
        await checkUnload(true)
        await button("模型服务").click()
        await button("退出登录").click()
        assert.equal(await button("保存工作台").count(), 0)
        assert.ok(await button("发送").isDisabled())
        assert.equal(await dialog.count(), 0)
    } finally {
        hold.resolve()
    }
    await page.getByRole("status").filter({ hasText: "保存中…" }).waitFor({ state: "hidden" })
    await button("收起 AI").waitFor()
    assert.equal(await instruction.inputValue(), "保留未发送的指令")
    await checkUnload(false)
    assert.equal(saves, 1)
    const createdId = new URL(page.url()).searchParams.get("workspace")
    const createdLogs = await (await page.request.get(origin + "/api/workspaces/" + createdId + "/logs")).json()
    assert.ok(createdLogs.items.every(item => item.workspaceId === createdId))
    assert.ok(createdLogs.items.some(item => item.kind === "ai" && item.surface === "create"))
    assert.ok(createdLogs.items.some(item => item.code === "preview"))
    assert.ok(createdLogs.items.some(item => item.code === "create"))
    assert.deepEqual(await checkMainNavigation(page, "我的工作台"), positions)
    const originalEntry = await page.evaluate(() => history.length)
    const creation = turns.at(-1)
    await page.route(origin + "/api/assistant/turns", route => route.fulfill({ status: 422, json: {
        requestId: route.request().postDataJSON().requestId, traceId: crypto.randomUUID(),
        code: "ai_sources_restricted", stage: "sources", error: "访问受限", action: "reselect", retryable: false,
    } }), { times: 1 })
    await button("发送").click()
    await button("核对数据源").waitFor()
    assert.equal(turns.at(-1).conversationId, creation.conversationId)
    await openWorkspaceCreation(page)
    assert.equal(await prompt.inputValue(), "")
    await prompt.fill("退出后清空的文字")
    await button("我的工作台").click()
    await page.locator("#main-content").getByRole("button", { name: "记录工作台", exact: true }).click()
    await button("展开 AI").click()
    assert.equal(await instruction.inputValue(), "保留未发送的指令")
    const sidebar = page.getByRole("complementary", { name: "AI 工作台助手" })
    assert.equal(await sidebar.getByText(creation.instruction, { exact: true }).count(), 0)
    await sidebar.getByText(/当前仅可对话/).waitFor()
    await button("核对数据源").click()
    await button("确认选择").click()
    await instruction.fill("修改标题")
    await checkUnload(false)
    // Failed autosaves leave a local draft subject to the same navigation protections.
    const workspaceId = new URL(page.url()).searchParams.get("workspace")
    await page.route(origin + "/api/workspaces/" + workspaceId, (route) => route.abort("failed"), { times: 1 })
    await button("发送").click()
    await page.getByRole("alert").filter({ hasText: "保存失败" }).waitFor()
    assert.notEqual(turns.at(-1).conversationId, creation.conversationId)
    assert.equal(turns.at(-1).dialogueRef, undefined)
    await button("保存修改").waitFor()
    await checkUnload(true)
    // The first save and reopening from the list have the same URL but different editors.
    await page.evaluate(entry => history.go(entry - history.length), originalEntry)
    await dialog.getByRole("button", { name: "继续编辑" }).click()
    await button("保存修改").waitFor()
    await button("我的工作台").click()
    await dialog.getByRole("button", { name: "放弃并离开" }).click()
    await page.locator("#main-content").getByRole("button", { name: "创建工作台", exact: true }).click()
    assert.equal(await prompt.inputValue(), "", "Explicit creation must not resume another task's draft text")
    await prompt.fill("退出后清空的文字")
    await checkUnload(false)
    await button("退出登录").click()
    await login()
    assert.equal(await prompt.inputValue(), "")
    assert.equal(await button("运行日志").count(), 0)
    await button("模型服务").click()
    await button("编辑 自定义（OpenAI 兼容） 配置").click()
    assert.deepEqual(await checkMainNavigation(page, "模型服务"), positions)
    const name = page.getByLabel("服务名称", { exact: true })
    const originalName = await name.inputValue()
    await name.fill("临时模型服务")
    await checkUnload(true)
    await name.fill(originalName)
    await checkUnload(false)
    await page.getByLabel("API 密钥", { exact: true }).fill("temporary-fixture")
    await checkUnload(true)
    await button("退出登录").click()
    await dialog.getByRole("button", { name: "放弃并退出" }).click()
    await page.getByLabel("管理员账号").waitFor()
    await checkUnload(false)
    assert.deepEqual(native, [])
}
