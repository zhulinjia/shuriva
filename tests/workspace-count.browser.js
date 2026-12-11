// Start a fresh isolated fixture with SHURIVA_BROWSER_FIXTURE_PORT=4619 pnpm demo.
// Run with playwright-cli -s=shuriva-count run-code --filename=tests/workspace-count.browser.js.
// oxlint-disable-next-line no-unused-expressions -- Playwright CLI evaluates this function directly.
async (page) => {
    const origin = "http://127.0.0.1:4619"
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    const view = await context.newPage()
    view.setDefaultTimeout(10_000)
    const main = view.locator("#main-content")
    const button = (scope, name) => scope.getByRole("button", { name, exact: true })
    const module = (name) => main.locator("section").filter({ has: view.getByRole("heading", { name, exact: true }) }).last()
    const total = module("订单总数")
    const alert = module("订单量告警")
    const orders = module("订单列表")
    const cell = (name) => orders.getByRole("cell", { name, exact: true })
    const status = main.getByLabel("订单状态", { exact: true })
    const dayFrom = main.getByLabel("下单日期起始值", { exact: true })
    const dayTo = main.getByLabel("下单日期结束值", { exact: true })
    const reference = main.getByLabel("订单号", { exact: true })
    const errors = []
    view.on("pageerror", (error) => errors.push(error.message))
    function assert(ok, reason) {
        if (!ok) throw new Error(reason)
    }
    async function expectCount(n) {
        await total.getByText(String(n), { exact: true }).waitFor()
        await alert.getByText(String(n), { exact: true }).waitFor()
        await alert.getByText("需要处理", { exact: true }).waitFor({ state: n > 10 ? "visible" : "hidden" })
    }

    try {
        const info = await (await view.request.get(origin + "/test-info")).json()
        assert(new URL(info.provider).hostname === "127.0.0.1" && info.generationRequests === 0, "Use a fresh local model fixture")
        await view.goto(origin)
        await view.getByLabel("管理员账号").fill("admin")
        await view.getByLabel("密码", { exact: true }).fill("shuriva")
        await button(view, "登录").click()
        await button(main, "创建工作台").first().click()
        await main.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("生成订单统计，按状态、下单日期筛选；超过 10 笔告警。")
        await button(main, "选择数据源").click()
        await view.getByLabel("选择 验收测试库").check()
        await button(view, "确认选择").click()
        const [generated] = await Promise.all([
            view.waitForResponse((response) => response.url() === origin + "/api/ai/generate"),
            button(main, "开始构建工作台").click(),
        ])
        assert(generated.ok(), "Fixture generation failed: HTTP " + generated.status())
        await expectCount(10)
        assert(await status.inputValue() === "open", "Generated default filter must be visible")
        await button(main, "清空共享筛选").click()
        await expectCount(12)
        await cell("SO-01").waitFor()
        await button(orders, "下一页").click()
        await cell("SO-06").waitFor()
        await expectCount(12)

        await status.fill("open")
        await button(main, "应用共享筛选").click()
        await expectCount(10)
        await cell("SO-01").waitFor()
        assert(await button(orders, "上一页").isDisabled(), "Shared filters must reset pagination")
        await dayFrom.fill("2026-06-01")
        await dayTo.fill("2026-06-01")
        await button(main, "应用共享筛选").click()
        await expectCount(9)
        await reference.fill("SO-03")
        await button(orders, "应用筛选").click()
        await orders.getByText("当前显示 1 条", { exact: true }).waitFor()
        await cell("SO-03").waitFor()
        assert(await orders.getByRole("row").count() === 2, "Local search must restrict table rows")
        await expectCount(9)
        await button(orders, "查看详情：3").click()
        const detail = view.getByRole("dialog", { name: "订单详情", exact: true })
        await detail.getByText("SO-03", { exact: true }).waitFor()
        await button(detail, "关闭详情").click()

        await status.fill("unknown-status")
        await button(main, "应用共享筛选").click()
        await expectCount(0)
        await orders.getByText("没有符合条件的数据。", { exact: true }).waitFor()
        const [saved] = await Promise.all([
            view.waitForResponse((response) => response.url() === origin + "/api/workspaces" && response.request().method() === "POST"),
            button(main, "保存工作台").click(),
        ])
        assert(saved.ok(), "Could not save generated workspace")
        const workspace = await saved.json()
        const persisted = workspace.document.components.find((component) => component.id === "alert")
        assert(persisted.display.props.threshold === 10 && persisted.filtersFrom.tableId === "orders-list", "Save lost the alert configuration")
        await button(main, "保存工作台").waitFor({ state: "hidden" })
        await view.reload()
        await button(main, "订单统计工作台").click()
        await expectCount(10)
        assert(await status.inputValue() === "open", "Reopening must restore the saved default filter")

        const queryUrl = origin + "/api/workspaces/" + workspace.id + "/query"
        await view.route(queryUrl, (route) => {
            if (route.request().postDataJSON().componentId === "total") {
                return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "source offline" }) })
            }
            return route.continue()
        })
        await button(total, "重新查询").click()
        await total.getByRole("alert").waitFor()
        assert(!(await total.getByText("0", { exact: true }).count()), "A failed count was shown as zero")
        await alert.getByText("10", { exact: true }).waitFor()
        await cell("SO-01").waitFor()
        await view.unroute(queryUrl)
        await button(total, "重试").click()
        await expectCount(10)
        const finalInfo = await (await view.request.get(origin + "/test-info")).json()
        assert(finalInfo.generationRequests === 1, "Filtering, pagination, retry and reopening must not call the model")
        assert(errors.length === 0, errors.join("\n"))
        return { counts: [12, 10, 9, 0], threshold: 10, modelRequests: finalInfo.generationRequests, savedAndReopened: true, recoveredQuery: true }
    } finally {
        await context.close()
    }
}
