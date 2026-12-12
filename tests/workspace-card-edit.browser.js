export default async function runScenario(page, origin) {
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(12_000)
    const view = await context.newPage()
    view.setDefaultTimeout(10_000)
    const main = view.locator("#main-content")
    const button = (name) => main.getByRole("button", { name, exact: true })
    const card = (name) => main.locator("section").filter({ has: view.getByRole("heading", { name, exact: true }) }).last()
    const total = card("订单总数")
    const alert = card("订单量告警")
    const table = card("订单明细").getByRole("table")
    const store = main.getByLabel("门店", { exact: true })
    const errors = []
    view.on("pageerror", (error) => errors.push(error.message))
    function assert(ok, message) {
        if (!ok) throw new Error(message)
    }
    async function counts(all, filtered, warning) {
        await total.getByText(String(all), { exact: true }).waitFor()
        await alert.getByText(String(filtered), { exact: true }).waitFor()
        await alert.getByText("需要处理", { exact: true }).waitFor({ state: warning ? "visible" : "hidden" })
    }
    async function submit(path, method, action) {
        const [response] = await Promise.all([
            view.waitForResponse((r) => r.url() === origin + path && r.request().method() === method),
            action(),
        ])
        assert(response.ok(), method + " " + path + " returned " + response.status())
        return response
    }
    let submittedEdits = 0
    async function edit(instruction) {
        submittedEdits++
        await view.getByRole("textbox", { name: "描述工作台需求" }).fill(instruction)
        const response = await submit("/api/ai/generate", "POST", () => view.getByRole("button", { name: "生成修改", exact: true }).click())
        const request = response.request().postDataJSON()
        assert(request.targetComponentId === "alert", "Local edit must identify the intended card")
        const { document } = await response.json()
        const withoutTarget = (doc) => ({ ...doc, components: doc.components.filter((c) => c.id !== "alert") })
        assert(JSON.stringify(withoutTarget(request.current)) === JSON.stringify(withoutTarget(document)), "Local edit changed other bindings")
        return document.components.find((c) => c.id === "alert")
    }
    async function chooseStore(name) {
        await store.fill(name)
        await button("应用共享筛选").click()
        await table.getByRole("cell", { name, exact: true }).first().waitFor()
    }
    try {
        const info = await (await view.request.get(origin + "/test-info")).json()
        assert(new URL(info.provider).hostname === "127.0.0.1", "Expected an isolated local fixture")
        await view.goto(origin)
        await view.getByLabel("管理员账号").fill("admin")
        await view.getByLabel("密码", { exact: true }).fill("shuriva")
        await view.getByRole("button", { name: "登录", exact: true }).click()
        await button("创建工作台").first().click()
        await main.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("生成门店订单看板，默认门店江北，统计总数并超过 10 笔告警。")
        await button("选择数据源").click()
        await view.getByLabel("选择 验收测试库").check()
        await view.getByRole("button", { name: "确认选择", exact: true }).click()
        await submit("/api/ai/generate", "POST", () => button("开始构建工作台").click())
        await counts(26, 26, true)
        await table.getByRole("cell", { name: "江北", exact: true }).first().waitFor()
        const firstRow = await table.locator("tbody tr").first().elementHandle()
        let previewRequests = 0
        const trackPreview = (request) => {
            if (request.url() === origin + "/api/workspaces/preview") previewRequests++
        }
        view.on("request", trackPreview)
        await button("修改指标卡：订单量告警").click()
        await edit("超过 30 笔才提醒")
        await counts(26, 26, false)
        assert(previewRequests === 0, "A threshold edit in the same draft must reuse the current query results")
        assert(await firstRow.evaluate((row) => row.isConnected), "A threshold edit must keep the displayed table rows")
        view.off("request", trackPreview)
        const refreshed = await submit("/api/workspaces/preview", "POST", () => alert.getByRole("button", { name: "重新查询" }).click())
        const refreshedCard = refreshed.request().postDataJSON().document.components.find((component) => component.id === "alert")
        assert(refreshedCard.display.props.threshold === 30, "Refreshing the draft must validate the latest complete document")
        await edit("超过 10 笔才提醒")
        await counts(26, 26, true)
        await button("修改指标卡：订单总数").focus()
        await view.keyboard.press("Enter")
        await view.getByRole("button", { name: "取消选中" }).click()
        const created = await submit("/api/workspaces", "POST", () => button("保存工作台").click())
        const workspacePath = "/api/workspaces/" + (await created.json()).id
        await button("保存工作台").waitFor({ state: "hidden" })

        await chooseStore("江南")
        await button("修改指标卡：订单量告警").click()
        const threshold = await edit("超过 20 笔才提醒")
        assert(threshold.display.props.threshold === 20, "Threshold edit was lost")
        await view.getByText(/告警阈值从 10 改为 20/).filter({ visible: true }).first().waitFor()
        assert(await store.inputValue() === "江南", "Editing reset the active store")
        await counts(26, 26, true)
        const narrowed = await edit("这张卡只统计待付款订单，仍然跟随门店筛选")
        assert(narrowed.filters?.[0]?.value === "待付款" && narrowed.display.props.threshold === 20, "Second edit lost the first")
        await view.getByText(/卡片专属筛选从「无」.*待付款/).filter({ visible: true }).first().waitFor()
        await counts(26, 20, false)
        await chooseStore("江北")
        await counts(26, 21, true)
        await button("下一页").click()
        await table.getByRole("cell", { name: "已付款", exact: true }).first().waitFor()
        assert(await table.getByRole("row").count() === 7, "Expected 6 rows of all statuses on page two")
        await counts(26, 21, true)

        await button("放弃修改").click()
        await counts(26, 26, true)
        await button("修改指标卡：订单量告警").click()
        await edit("只统计待付款订单，超过 20 笔才提醒，仍然跟随门店筛选")
        await counts(26, 21, true)
        const updated = await submit(workspacePath, "PUT", () => button("保存修改").click())
        const saved = (await updated.json()).document
        assert(saved.queries[0].filters.length === 0, "Table query unexpectedly includes the private filter")
        await button("保存修改").waitFor({ state: "hidden" })
        await view.reload()
        await counts(26, 21, true)
        await chooseStore("江南")
        await counts(26, 20, false)
        await store.fill("不存在的门店")
        await button("应用共享筛选").click()
        await counts(0, 0, false)
        await main.getByText("没有符合条件的数据。", { exact: true }).waitFor()
        const after = await (await view.request.get(origin + "/test-info")).json()
        assert(after.generationRequests - info.generationRequests === 1 + submittedEdits, "Daily interactions unexpectedly invoked the model")
        assert(!errors.length, errors.join("\n"))
        return { edits: submittedEdits, firstStore: [26, 21], secondStore: [26, 20], zero: true, discarded: true, reopened: true }
    } finally {
        await context.close()
    }
}
