import { draftReply } from "./fixtures/browser-assistant-reply.js"
import { deepStrictEqual } from "node:assert/strict"

import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function runScenario(page, origin) {
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(12_000)
    const view = await context.newPage()
    await view.clock.install()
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
        await main.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("生成订单统计，只统计 visible=1 的订单，按状态、下单日期筛选，默认状态为 open，超过 10 笔告警。")
        await button(main, "选择数据源").click()
        await view.getByLabel("选择 验收测试库").check()
        await button(view, "确认选择").click()
        const [generated] = await Promise.all([
            view.waitForResponse((response) => response.url() === origin + "/api/assistant/turns"),
            button(main, "发送").click(),
        ])
        assert(generated.ok(), "Fixture generation failed: HTTP " + generated.status())
        const initialCalls = (await (await view.request.get(origin + "/test-info")).json()).generationRequests
        const reply = await generated.json()
        assert(initialCalls > 0 && reply.blocks.some(block => block.kind === "draft" && block.document.components.some(item => item.type === "count")),
            "Expected a generated count workspace from the local model fixture")
        await expectCount(10)
        assert(await status.inputValue() === "open", "Generated default filter must be visible")
        await button(main, "清空页面筛选").click()
        await expectCount(12)
        await cell("SO-01").waitFor()
        // Community uses networkMode "always". Offline reads fail, then retry the same page.
        await context.setOffline(true)
        try {
            await button(orders, "下一页").click()
            await orders.getByRole("alert").getByText("无法连接 Shuriva 服务，请检查网络后重试。").waitFor()
            await orders.getByText(/仍显示上次结果/).waitFor()
            assert(await orders.locator("tbody[inert]").getByText("SO-01").isVisible(), "Keep the first page read-only on network failure")
        } finally {
            await context.setOffline(false)
        }
        const resume = Promise.withResolvers()
        await view.route(origin + "/api/workspaces/preview", async (route) => {
            await resume.promise
            await route.continue()
        }, { times: 1 })
        try {
            await button(orders, "重试").click()
            await orders.getByText("正在读取第 2 页…", { exact: true }).waitFor()
            assert(await button(orders, "上一页").isDisabled(), "Pagination must stay disabled until the retry finishes")
        } finally {
            resume.resolve()
        }
        await cell("SO-06").waitFor()
        await expectCount(12)

        await status.fill("open")
        await button(main, "应用页面筛选").click()
        await expectCount(10)
        await cell("SO-01").waitFor()
        assert(await button(orders, "上一页").isDisabled(), "Shared filters must reset pagination")
        await dayFrom.fill("2026-06-01")
        await dayTo.fill("2026-06-01")
        await button(main, "应用页面筛选").click()
        await expectCount(9)
        await reference.fill("SO-03")
        await button(orders, "应用筛选").click()
        await orders.getByText("第 1 页 · 第 1 条", { exact: true }).waitFor()
        await cell("SO-03").waitFor()
        assert(await orders.getByRole("row").count() === 2, "Local search must restrict table rows")
        await expectCount(9)
        await button(orders, "查看详情：3").click()
        const detail = view.getByRole("dialog", { name: "订单详情", exact: true })
        await detail.getByText("SO-03", { exact: true }).waitFor()
        await button(detail, "关闭详情").click()

        await status.fill("unknown-status")
        await button(main, "应用页面筛选").click()
        await expectCount(0)
        await orders.getByText("没有符合条件的数据。", { exact: true }).waitFor()
        const [saved] = await Promise.all([
            view.waitForResponse((response) => response.url() === origin + "/api/workspaces" && response.request().method() === "POST"),
            button(main, "保存工作台").click(),
        ])
        assert(saved.ok(), "Could not save generated workspace")
        const workspace = await saved.json()
        const persisted = workspace.document.components.find((component) => component.id === "alert")
        assert(persisted.display.props.threshold === 10, "Save lost the alert configuration")
        for (const id of ["total", "alert", "orders-list"]) {
            const item = workspace.document.components.find(component => component.id === id)
            deepStrictEqual(item.pageFilters.map(filter => filter.id), ["status", "day"])
            assert(!item.filtersFrom, "A page filter must not create a hidden dependency on another component")
        }
        await view.waitForURL(origin + "/community?workspace=" + workspace.id)
        await view.reload()
        await main.getByRole("heading", { name: "订单统计工作台", exact: true }).waitFor()
        await expectCount(10)
        assert(await status.inputValue() === "open", "Reopening must restore the saved default filter")

        const queryUrl = origin + "/api/workspaces/" + workspace.id + "/query"
        await view.route(queryUrl, (route) => {
            if (route.request().postDataJSON().componentId === "total") {
                return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "source offline" }) })
            }
            return route.continue()
        })
        await setAutoRefresh(view, total, 30)
        await view.clock.fastForward(31_000)
        await total.getByRole("alert").waitFor()
        assert(!(await total.getByText("0", { exact: true }).count()), "A failed count was shown as zero")
        await alert.getByText("10", { exact: true }).waitFor()
        await cell("SO-01").waitFor()
        await view.unroute(queryUrl)
        await button(total, "重试").click()
        await expectCount(10)
        await setAutoRefresh(view, total, 0)

        // SO-10 falls outside the range. SO-11 is paid and only appears with the default status cleared.
        const from = "2026-05-31"
        const to = "2026-06-01"
        await status.fill("")
        await dayFrom.fill(from)
        await dayTo.fill(to)
        await button(main, "应用页面筛选").click()
        await expectCount(11)
        await button(orders, "下一页").click()
        await cell("SO-11").waitFor()

        await status.fill("unapplied")
        const draft = structuredClone(workspace.document)
        draft.queries.find((query) => query.id === "orders").limit = 3
        await view.route(origin + "/api/assistant/turns", (route) => route.fulfill({ json: draftReply(route, draft) }), { times: 1 })
        await button(main, "展开 AI").click()
        await view.getByLabel("描述工作台需求").fill("订单列表每页显示 3 条")
        // A failed autosave leaves the proposed page size available for inspection and discard.
        await view.route(origin + "/api/workspaces/" + workspace.id, (route) => route.abort("failed"), { times: 1 })
        await button(main, "发送").click()
        await main.getByRole("alert").filter({ hasText: "保存失败" }).waitFor()
        await orders.getByText("第 1 页 · 第 1–3 条", { exact: true }).waitFor()
        await button(main, "放弃修改").click()
        await expectCount(11)
        await cell("SO-11").waitFor()
        assert(await status.inputValue() === "unapplied", "Unsubmitted input must survive an unrelated page size edit")
        await status.fill("")
        assert(await cell("SO-10").count() === 0, "Discard must restore the applied date range")
        deepStrictEqual(
            [await status.inputValue(), await dayFrom.inputValue(), await dayTo.inputValue()],
            ["", from, to],
            "After discard, shared filters must match the restored order rows and counts",
        )

        // A page-only edit must have a visible summary if its autosave fails.
        const changed = structuredClone(workspace.document)
        delete changed.components.find(item => item.id === "alert").pageFilters
        await view.route(origin + "/api/assistant/turns", route => route.fulfill({ json: draftReply(route, changed) }), { times: 1 })
        await view.route(origin + "/api/workspaces/" + workspace.id, route => route.abort("failed"), { times: 1 })
        if (await button(main, "展开 AI").isVisible()) await button(main, "展开 AI").click()
        await view.getByLabel("描述工作台需求").fill("订单量告警不再使用页面筛选")
        await button(main, "发送").click()
        await main.getByRole("alert").filter({ hasText: "保存失败" }).waitFor()
        await main.getByText(/查看草稿变更/).click()
        await main.getByText(/「订单量告警」页面筛选从.*改为「无」/).waitFor()
        await cell("SO-01").waitFor()
        assert(await button(orders, "上一页").isDisabled(), "The affected table must reset to page one")
        await button(main, "放弃修改").click()
        await cell("SO-11").waitFor()

        // A retired table-owned binding cannot replace page filters, even with valid control IDs.
        const retired = structuredClone(workspace.document)
        for (const item of retired.components) {
            if (!item.pageFilters) continue
            if (item.type === "count") item.filtersFrom = { tableId: "orders-list", controlIds: ["status", "day"] }
            if (item.type === "table") item.controls = [...item.pageFilters, ...item.controls]
            delete item.pageFilters
        }
        const rejected = await view.request.post(origin + "/api/workspaces", {
            headers: { origin, "x-shuriva-request": "1" }, data: retired,
        })
        assert(rejected.status() === 400, "Table-owned filters must be rejected")
        await cell("SO-11").waitFor()

        const finalInfo = await (await view.request.get(origin + "/test-info")).json()
        assert(finalInfo.generationRequests === initialCalls, "Filtering, pagination, retry and reopening must not call the model")
        assert(errors.length === 0, errors.join("\n"))
        return { counts: [12, 10, 9, 0], threshold: 10, modelRequests: finalInfo.generationRequests, savedAndReopened: true, recoveredQuery: true }
    } finally {
        await context.close()
    }
}
