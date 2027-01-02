import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

export default async function runScenario(page, origin) {
    const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(12_000)
    const view = await context.newPage()
    await view.clock.install()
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
    async function counts(all, filtered, warning) {
        await total.getByText(String(all), { exact: true }).waitFor()
        await alert.getByText(String(filtered), { exact: true }).waitFor()
        await alert.getByText("需要处理", { exact: true }).waitFor({ state: warning ? "visible" : "hidden" })
    }
    async function submit(path, method, action, match = () => true) {
        const [response] = await Promise.all([
            view.waitForResponse((r) => r.url() === origin + path && r.request().method() === method && match(r.request())),
            action(),
        ])
        assert(response.ok(), method + " " + path + " returned " + response.status())
        return response
    }
    const modelCalls = async () => (await (await view.request.get(origin + "/test-info")).json()).generationRequests
    let expectedCalls = 0
    let submittedEdits = 0
    let workspace
    async function edit(instruction, interruptSave = false) {
        assert(await modelCalls() === expectedCalls, "Daily interactions unexpectedly invoked the model before editing")
        submittedEdits++
        await view.getByRole("textbox", { name: "描述工作台需求" }).fill(instruction)
        const path = workspace ? "/api/workspaces/" + workspace.id : "/api/workspaces"
        const method = workspace ? "PUT" : "POST"
        if (interruptSave) await view.route(origin + path, (route) => route.abort("failed"), { times: 1 })
        const [response, saved] = await Promise.all([
            submit("/api/assistant/turns", "POST", async () => {
                await view.getByRole("button", { name: "发送", exact: true }).click()
                if (!workspace) {
                    const dialog = view.getByRole("dialog", { name: "确认工作台变更" })
                    await dialog.getByRole("button", { name: "确认并保存" }).click()
                }
            }),
            interruptSave
                ? view.getByRole("alert").filter({ hasText: "保存失败" }).waitFor()
                : view.waitForResponse((r) => r.url() === origin + path && r.request().method() === method),
        ])
        const request = response.request().postDataJSON()
        const reply = await response.json()
        const trace = await view.request.get(origin + "/api/assistant/executions/" + reply.traceId)
        assert(trace.ok(), "Missing execution log for card edit")
        const { summary } = await trace.json()
        assert.equal(summary.requestId, reply.requestId)
        assert.equal(summary.delivery, "draft")
        assert.equal(summary.repair, "none")
        assert.ok(summary.calls > 0)
        expectedCalls += summary.calls
        assert.equal(await modelCalls(), expectedCalls, "A card edit must account for every model request")
        assert(request.editor.targetComponentId === "alert", "Local edit must identify the intended card")
        if (workspace) {
            assert(request.editor.workspaceId === workspace.id && request.editor.revision === workspace.revision, "Follow-up edit used an outdated workspace")
        } else {
            assert(request.editor.kind === "newDraft", "The first card edit must start from an unsaved draft")
        }
        const { document } = reply.blocks.find((block) => block.kind === "draft")
        const withoutTarget = (doc) => ({ ...doc, components: doc.components.filter((c) => c.id !== "alert") })
        assert(JSON.stringify(withoutTarget(request.editor.document)) === JSON.stringify(withoutTarget(document)), "Local edit changed other bindings")
        if (interruptSave) {
            await button("保存修改").waitFor()
        } else {
            assert(saved.status() === (workspace ? 200 : 201), "Card edit did not save automatically")
            const next = await saved.json()
            if (workspace) {
                assert(next.id === workspace.id && next.revision === workspace.revision + 1, "Card edit saved the wrong revision")
            }
            workspace = next
            await main.getByText("已自动保存", { exact: true }).waitFor()
            await button("收起 AI").waitFor()
            assert(await button("保存修改").count() === 0, "A successful edit still requires manual saving")
        }
        return document.components.find((c) => c.id === "alert")
    }
    async function chooseStore(name) {
        await store.fill(name)
        await button("应用页面筛选").click()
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
        await main.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("生成门店订单看板，默认门店 store 为「江北」，统计总数并超过 10 笔告警。")
        await button("选择数据源").click()
        await view.getByLabel("选择 验收测试库").check()
        await view.getByRole("button", { name: "确认选择", exact: true }).click()
        await submit("/api/assistant/turns", "POST", () => button("发送").click())
        expectedCalls = info.generationRequests + 2 // describe_dataset, propose_workspace
        assert(await modelCalls() === expectedCalls, "Unexpected number of model requests during creation")
        await counts(26, 26, true)
        await table.getByRole("cell", { name: "江北", exact: true }).first().waitFor()
        const firstRow = await table.locator("tbody tr").first().elementHandle()
        let previewRequests = 0
        const trackPreview = (request) => {
            if (request.url() === origin + "/api/workspaces/preview") previewRequests++
        }
        view.on("request", trackPreview)
        await view.route(origin + "/api/workspaces", async (route) => {
            if (route.request().method() !== "POST") return route.continue()
            try {
                await counts(26, 26, false)
                assert(await firstRow.evaluate((row) => row.isConnected), "A local threshold edit must keep the displayed table rows")
            } finally {
                await route.continue()
            }
        }, { times: 1 })
        await button("修改指标卡：订单量告警").click()
        await button("仅限此组件").click()
        await edit("超过 30 笔才提醒")
        await counts(26, 26, false)
        assert(previewRequests === 0, "A threshold edit in the same draft must reuse the current query results")
        await firstRow.dispose()
        view.off("request", trackPreview)
        const workspacePath = "/api/workspaces/" + workspace.id
        await setAutoRefresh(view, alert, 30)
        const refreshed = await submit(workspacePath + "/query", "POST",
            () => view.clock.fastForward(31_000), (request) => request.postDataJSON().componentId === "alert")
        await setAutoRefresh(view, alert, 0)
        const read = refreshed.request().postDataJSON()
        assert(read.componentId === "alert" && read.revision === workspace.revision, "Refresh must read the latest saved card")
        const refreshedCard = workspace.document.components.find((component) => component.id === "alert")
        assert(refreshedCard.display.props.threshold === 30, "The first save lost the threshold")
        await edit("超过 10 笔才提醒")
        await counts(26, 26, true)
        await button("修改指标卡：订单总数").focus()
        await view.keyboard.press("Enter")
        await view.getByText(/当前仍有限制/).waitFor()
        await view.getByText("仅限「订单量告警」", { exact: true }).waitFor()
        await view.getByRole("button", { name: "取消选中" }).click()
        await button("保存工作台").waitFor({ state: "hidden" })

        await chooseStore("江南")
        await button("修改指标卡：订单量告警").click()
        await button("仅限此组件").click()
        const threshold = await edit("超过 20 笔才提醒")
        assert(threshold.display.props.threshold === 20, "Threshold edit was lost")
        await view.getByText(/告警阈值从 10 改为 20/).filter({ visible: true }).first().waitFor()
        assert(await store.inputValue() === "江南", "Editing reset the active store")
        await counts(26, 26, true)
        // Exercise discard on a failed save. The preceding threshold edit is already committed.
        const narrowed = await edit("这张卡只统计「待付款」订单，仍然跟随门店筛选", true)
        assert(narrowed.filters?.[0]?.value === "待付款" && narrowed.display.props.threshold === 20, "Second edit lost the first")
        const conversation = view.locator(".workspace-conversation")
        const filterChange = conversation.getByText(/卡片专属筛选从「无」.*待付款/).filter({ visible: true })
        const scopeNotice = conversation.getByText(/卡片专属筛选从.*本卡继续使用页面筛选「门店」/s).filter({ visible: true })
        assert(!await filterChange.count() && !await scopeNotice.count(), "Failed save must not issue an edit receipt")
        assert(await store.inputValue() === "江南", "A card-only filter must preserve the selected store")
        await counts(26, 20, false)
        await table.getByRole("cell", { name: "江南", exact: true }).first().waitFor()
        await chooseStore("江北")
        await counts(26, 21, true)
        await button("下一页").click()
        await table.getByRole("cell", { name: "已付款", exact: true }).first().waitFor()
        assert(await table.getByRole("row").count() === 7, "Expected 6 rows of all statuses on page two")
        await counts(26, 21, true)

        await button("放弃修改").click()
        await counts(26, 26, true)
        await button("修改指标卡：订单量告警").click()
        await button("解除限制").waitFor()
        await edit("只统计「待付款」订单，超过 20 笔才提醒，仍然跟随门店筛选")
        await filterChange.first().waitFor()
        await scopeNotice.first().waitFor()
        await counts(26, 21, true)
        const saved = workspace.document
        const savedCard = saved.components.find((component) => component.id === "alert")
        assert(savedCard.filters?.[0]?.value === "待付款" && savedCard.display.props.threshold === 20, "Saved card lost its filter or threshold")
        assert(saved.queries[0].filters.length === 0, "Table query unexpectedly includes the private filter")
        await button("保存修改").waitFor({ state: "hidden" })
        await view.reload()
        await counts(26, 21, true)
        await chooseStore("江南")
        await counts(26, 20, false)
        await store.fill("不存在的门店")
        await button("应用页面筛选").click()
        await counts(0, 0, false)
        await main.getByText("没有符合条件的数据。", { exact: true }).waitFor()
        assert(await modelCalls() === expectedCalls, "Daily interactions unexpectedly invoked the model")
        assert(!errors.length, errors.join("\n"))
        return { edits: submittedEdits, firstStore: [26, 21], secondStore: [26, 20], zero: true, discarded: true, reopened: true }
    } finally {
        await context.close()
    }
}
