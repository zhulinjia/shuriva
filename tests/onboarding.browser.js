import assert from "node:assert/strict"
import { checkMainNavigation } from "./fixtures/workspace-navigation.js"

const guide = page => page.getByRole("region", { name: "首次创建工作台" })
const button = (page, name) => page.getByRole("button", { name, exact: true })
const prompt = page => page.getByRole("textbox", { name: "描述你想完成的业务任务" })

async function emptySetup(page, origin) {
    const release = Promise.withResolvers()
    const sources = origin + "/api/datasources"
    await page.route(sources, async route => {
        await release.promise
        await route.fulfill({ json: [] })
    })
    await page.route(origin + "/api/settings/ai/providers", route => route.fulfill({ json: { activeServiceId: null, providers: [] } }))
    await page.goto(origin)
    const setup = guide(page)
    const link = name => setup.getByRole("link", { name, exact: true })
    try {
        await setup.getByText("正在读取数据源…").waitFor()
        assert.equal(await link("添加数据源").count(), 0)
        assert.ok(await button(setup, "创建工作台").isEnabled())
    } finally {
        release.resolve()
    }
    const positions = await checkMainNavigation(page, "我的工作台")
    await link("添加数据源").click()
    await page.getByText("还没有数据源").waitFor()
    assert.deepEqual(await checkMainNavigation(page, "数据源"), positions)
    await button(page, "我的工作台").click()
    await link("配置模型").click()
    await button(page, "添加服务").waitFor()
    assert.deepEqual(await checkMainNavigation(page, "模型服务"), positions)
    await button(page, "我的工作台").click()
    await page.setViewportSize({ width: 320, height: 568 })
    await link("配置模型").waitFor()
    assert.ok(await setup.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1))
    await button(setup, "创建工作台").click()
    await button(page, "添加数据源").waitFor()
    await button(page, "配置模型").waitFor()
    await prompt(page).fill("查看记录")
    await button(page, "配置模型").click()
    await page.getByRole("dialog", { name: "配置生成模型" }).waitFor()
    await page.keyboard.press("Escape")
    assert.equal(await prompt(page).inputValue(), "查看记录")
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.unroute(sources)
    await page.goto(origin)
    await setup.getByText("已添加 1 个").waitFor()
    await link("配置模型").waitFor()
    assert.equal(await setup.getByText(/SQL/).count(), 0)
    await button(setup, "创建工作台").click()
    await button(page, "配置模型").waitFor()
    await page.getByText(/请选择数据源并配置生成模型/).waitFor()
    assert.equal(await button(page, "SQL").count(), 0)
}

async function customize(page, turns) {
    const queries = []
    const capture = request => { if (/\/(query|preview|query-details)$/.test(request.url())) queries.push(request.method()) }
    page.on("request", capture)
    const input = prompt(page)
    const summary = button(page, "定制趋势分析模板")
    await page.setViewportSize({ width: 375, height: 720 })
    await summary.focus()
    await page.keyboard.press("Enter")
    const choice = name => page.getByRole("combobox", { name, exact: true })
    assert.equal(await choice("时间粒度").inputValue(), "auto")
    await page.getByText(/展示趋势折线图，自动选择时间粒度/).waitFor()
    await choice("时间粒度").selectOption("minute")
    await page.getByText(/按分钟展示趋势折线图/).waitFor()
    await choice("业务指标").selectOption("orders")
    await choice("对比方式").selectOption("year")
    await choice("时间粒度").selectOption("week")
    await choice("统计范围").selectOption("month")
    await page.getByText("建图后如何查看明细？", { exact: true }).click()
    await page.getByText(/给刚建的折线图.*侧边栏.*订单/).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await button(page, "填入需求").press("Enter")
    assert.match(await input.inputValue(), /下单时间.*本月.*订单标识去重.*按周.*上年同期/)
    assert.doesNotMatch(await input.inputValue(), /侧边栏/)
    assert.ok(await input.evaluate(el => document.activeElement === el))
    await input.fill("待替换的内容")
    await summary.click()
    await choice("业务指标").selectOption("users")
    await button(page, "填入需求").click()
    assert.match(await input.inputValue(), /^以注册时间.*本月.*按周.*上年同期/)
    assert.ok(await input.evaluate(el => document.activeElement === el))
    assert.equal(await summary.getAttribute("aria-expanded"), "false")
    await button(page, "订阅分析").click()
    assert.match(await input.inputValue(), /^创建一个订阅分析工作台/)
    assert.equal(await page.getByRole("button", { name: /^(追加到末尾|替换原文|取消|撤销示例)$/ }).count(), 0)
    await page.getByRole("button", { name: "选择数据源", exact: true }).waitFor()
    page.off("request", capture)
    assert.deepEqual(queries, [])
    await input.clear()
    await page.setViewportSize({ width: 1280, height: 800 })
    assert.deepEqual(turns, [])
}

export default async function onboarding(page, origin) {
    page.setDefaultTimeout(12_000)
    const errors = []
    const turns = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().endsWith("/api/assistant/turns")) turns.push(request.postDataJSON())
    })
    const headers = { origin, "x-shuriva-request": "1" }
    assert.ok((await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })).ok())
    await emptySetup(page, origin)
    const providers = origin + "/api/settings/ai/providers"
    await page.unroute(providers)
    const sources = origin + "/api/datasources"
    await page.route(sources, route => route.fulfill({ json: [] }))
    await page.goto(origin)
    await guide(page).getByText(/请先添加数据源，再向 AI 提问/).waitFor()
    await page.unroute(sources)
    await page.route(providers, route => route.fulfill({ status: 503, json: { error: "目录不可用" } }), { times: 1 })
    await page.goto(origin)
    const setup = guide(page)
    await setup.getByRole("alert").waitFor()
    assert.equal(await setup.getByRole("link", { name: "配置模型" }).count(), 0)
    await button(setup, "重试读取模型").click()
    await setup.getByText("已启用 1 个").waitFor()
    const create = button(setup, "创建工作台")
    for (const [width, height] of [[1366, 768], [1024, 640], [375, 667], [320, 568]]) {
        await page.setViewportSize({ width, height })
        const layout = await create.evaluate(button => {
            const section = button.closest("section")
            const style = getComputedStyle(button)
            const luminance = color => color.match(/\d+/g).slice(0, 3).reduce((sum, channel, index) => {
                const c = Number(channel) / 255
                return sum + [0.2126, 0.7152, 0.0722][index] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
            }, 0)
            const fg = luminance(style.color)
            const bg = luminance(style.backgroundColor)
            return {
                overflow: section.scrollWidth > section.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1,
                visible: button.getBoundingClientRect().bottom <= innerHeight,
                contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
            }
        })
        assert.equal(layout.overflow, false)
        assert.equal(layout.visible, true)
        assert.ok(layout.contrast >= 4.5)
        assert.equal(await create.count(), 1)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await button(setup, "创建工作台").click()
    await page.getByText(/发送前请选择至少一个数据源/).waitFor()
    await customize(page, turns)
    await button(page, "选择数据源").click()
    const source = page.getByLabel("选择 验收测试库")
    assert.equal(await source.isChecked(), false)
    await source.check()
    await button(page, "确认选择").click()
    const ready = page.getByText("先预览结果，再决定是否保存为工作台。")
    await ready.waitFor()
    assert.equal(await button(page, "SQL").count(), 0)
    await prompt(page).fill("保留本次来源")
    await button(page, "定制趋势分析模板").click()
    await button(page, "填入需求").click()
    await ready.waitFor()
    assert.match(await prompt(page).inputValue(), /^以注册时间/)
    assert.deepEqual(turns, [])
    await prompt(page).fill("查看记录")
    await button(page, "发送").click()
    await button(page, "保存工作台").waitFor()
    assert.equal(turns.length, 1)
    assert.equal(turns[0].datasourceIds.length, 1)
    const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/workspaces"))
    // Check the first frame with saved controls, before any later render can clear a stale leave guard.
    const [state] = await Promise.all([
        page.waitForFunction(() => document.querySelector('main [aria-label="版本历史"]') && ({
            canLeave: window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
        })),
        button(page, "保存工作台").click(),
    ])
    assert.deepEqual(await state.jsonValue(), { canLeave: true })
    const { id } = await (await saved).json()
    await page.waitForURL(origin + "/community?workspace=" + id)
    await button(page, "返回工作台列表").click()
    await page.getByRole("list", { name: "工作台列表" }).waitFor()
    assert.equal(await setup.count(), 0)
    assert.equal(await button(page, "创建工作台").count(), 1)
    assert.deepEqual(errors, [])
}
