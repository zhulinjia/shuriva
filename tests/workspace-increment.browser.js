import { fixtureAccess } from "./fixtures/browser-access.js"
import { activateProposal } from "./fixtures/display-proposal.js"
import { checkEditDialogue } from "./fixtures/edit-dialogue.js"
import { headers as transformHeaders } from "./fixtures/transform-editor.js"
import assert from "node:assert/strict"

// Isolated SQLite and scripted tool decisions. No changes to the configured user instance.
export default async function workspaceIncrement(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (url, data) => {
        const response = await page.request.post(origin + url, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "充值验收库", engine: "sqlite", config: { path: paymentPath } })
    const path = origin + "/api/datasources/" + source.id
    const { preferences, tables } = await (await page.request.get(path + "/schema")).json()
    const metadata = await page.request.put(path + "/metadata", { headers, data: {
        ...preferences, access: fixtureAccess(tables), tables: [{ name: "payments", description: "充值流水",
            columns: [{ name: "state", description: "PAID 表示充值成功" }] }],
    } })
    assert.ok(metadata.ok())
    const initial = await post("/api/workspaces", {
        version: 3, title: "用户列表",
        queries: [{
            id: "users",
            datasourceId: source.id,
            table: "members",
            fields: ["user_id"],
            limit: 10,
            operation: { id: "data.query", version: 2 },
            sql: "SELECT user_id FROM members ORDER BY user_id ASC",
        }],
        components: [{ id: "people", type: "table", queryId: "users", title: "用户明细",
            columns: [{ field: "user_id", label: "用户编号", width: 220, hint: "保留列说明" }] }],
    })
    const url = origin + "/api/workspaces/" + initial.id
    const writes = []
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (r) => {
        if (r.url() === url && r.method() === "PUT") writes.push(r.postDataJSON())
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const region = (name) => page.getByRole("region", { name, exact: true })
    const table = region("用户明细")
    const amount = region("累计充值金额")
    const count = region("充值笔数")
    const trend = region("每日充值趋势")
    const save = async (name, keyboard = false) => {
        const pending = page.waitForResponse((r) => r.url() === url && r.request().method() === "PUT")
        if (keyboard) await button(name).press("Enter")
        else await button(name).click()
        const response = await pending
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin + "/community?workspace=" + initial.id)
    await table.getByText("member-only-101", { exact: true }).waitFor()
    await button("展开 AI").click()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const goal = "在上方增加会员累计充值金额、充值笔数，再增加每日充值趋势图"
    const answer = "全部记录都算充值，金额按原值/分展示"
    await editor.fill("查下数据表结构")
    await button("发送").click()
    await button("选择此表").click()
    await button("仅限此表").click()
    const ask = async (instruction) => {
        await editor.fill(instruction)
        const done = page.waitForResponse(origin + "/api/assistant/turns")
        await button("发送").click()
        const response = await done
        assert.ok(response.ok(), await response.text())
        await button("取消请求").waitFor({ state: "hidden" })
        return response.request().postDataJSON().continuation
    }
    await ask("核对统计方式")
    await page.getByText("金额按什么单位显示？", { exact: true }).waitFor()
    const hint = await ask("单位为分")
    assert.deepEqual(Object.keys(hint), ["objectRef"])
    await button("所有记录").click()
    const combined = await ask("所有记录")
    assert.equal(combined.previousInstruction, undefined)
    assert.equal(combined.goal, undefined)
    assert.ok(combined.objectRef === hint.objectRef && combined.choicesRef)
    assert.equal(await button("选择此表").count(), 0, "A result must not replace a locked table")
    await editor.fill(goal)
    await button("发送").click()
    await button(answer).click()
    assert.equal(await editor.inputValue(), answer)
    assert.equal(writes.length, 0)
    const request = page.waitForRequest(origin + "/api/assistant/turns")
    const confirmEdit = async () => {
        const before = writes.length
        await button("发送").click()
        await page.getByRole("dialog", { name: "确认工作台变更" }).waitFor()
        assert.equal(writes.length, before)
        return save("确认并保存")
    }
    const result = await confirmEdit()
    const continuation = (await request).postDataJSON().continuation
    assert.ok(continuation.objectRef && continuation.choicesRef)
    assert.equal(continuation.optionIndex, 0)
    assert.equal(continuation.goal, undefined)
    assert.equal(continuation.previousInstruction, undefined)
    assert.equal(result.revision, initial.revision + 1)
    assert.deepEqual(result.document.components.map((x) => x.id), ["amount", "payments", "trend", "people"])
    assert.deepEqual(result.document.queries[0], initial.document.queries[0])
    assert.deepEqual(result.document.components.at(-1), initial.document.components[0])
    await amount.getByText("12000", { exact: true }).waitFor()
    await count.getByText("5", { exact: true }).waitFor()
    await trend.locator("path.recharts-line-curve").waitFor()
    await table.getByText("member-only-101", { exact: true }).waitFor()
    assert.equal(writes.length, 1)
    await button("解除限制").waitFor()
    const stillLimited = await ask("核对统计方式")
    assert.equal(stillLimited.objectRef, hint.objectRef, "Saving must preserve the explicit table restriction")
    await button("清除选择").click()
    const focused = page.waitForRequest(origin + "/api/assistant/turns")
    const applied = await ask("查下数据表结构")
    const { recent } = (await focused).postDataJSON().editor
    assert.equal(recent.revision, result.revision)
    assert.deepEqual(recent.turns, [["amount", "payments", "trend"].map((id) => ({ id, change: "added" }))])
    assert.equal(applied, undefined)
    assert.ok((await focused).postDataJSON().dialogueRef)
    assert.deepEqual((await save("撤销")).document, initial.document)
    await amount.waitFor({ state: "detached" })
    const cleared = page.waitForRequest(origin + "/api/assistant/turns")
    assert.equal(await ask("查下数据表结构"), undefined)
    assert.equal((await cleared).postDataJSON().editor.recent, undefined)
    assert.deepEqual((await save("重做")).document, result.document)
    await page.reload()
    await trend.locator("path.recharts-line-curve").waitFor()
    await amount.getByText("12000", { exact: true }).waitFor()
    const bounds = async (regions) => Promise.all(regions.map((region) => region.boundingBox()))
    const [left, right, plot, list] = await bounds([amount, count, trend, table])
    assert.ok(Math.abs(left.y - right.y) < 2 && right.x > left.x + left.width)
    assert.ok(plot.y > left.y && list.y > plot.y && plot.width > left.width * 1.9)
    assert.equal(writes.length, 3)

    const dialog = page.getByRole("dialog", { name: "调整布局" })
    await button("调整布局").click()
    await dialog.getByLabel("累计充值金额权重").fill("3")
    await dialog.getByRole("button", { name: "取消" }).click()
    assert.equal(writes.length, 3)
    await button("调整布局").click()
    assert.equal(await dialog.getByLabel("累计充值金额权重").inputValue(), "1")
    await dialog.getByLabel("累计充值金额权重").fill("2")
    await dialog.getByLabel("充值笔数权重").fill("1")
    await button("上移充值笔数").press("Enter")
    const arranged = await save("应用布局", true)
    await dialog.waitFor({ state: "hidden" })
    const order = node => node.type === "component" ? [node.componentId] : node.children.flatMap(order)
    assert.deepEqual(order(arranged.document.layout), ["payments", "amount", "trend", "people"])
    assert.deepEqual(arranged.document.components, result.document.components)
    assert.deepEqual(arranged.document.queries, result.document.queries)
    assert.equal(writes.length, 4)
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "调整布局", null, { timeout: 4000 })
    await page.reload()
    await amount.getByText("12000", { exact: true }).waitFor()
    const [wide, narrow] = await bounds([amount, count])
    assert.ok(wide.x > narrow.x && wide.width > narrow.width * 1.9)
    const historyRead = page.waitForResponse(response => response.url() === url + "/versions/query" &&
        response.request().postDataJSON()?.componentId === "payments")
    await button("版本历史").click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    const historyResult = await historyRead
    assert.ok(historyResult.ok(), await historyResult.text())
    assert.equal(historyResult.request().postDataJSON().targetRevision, arranged.revision)
    await history.getByRole("region", { name: "充值笔数" }).getByText("5", { exact: true }).waitFor()
    await history.getByRole("tab", { name: "修改详情" }).click()
    await history.getByText(/权重|布局/).first().waitFor()
    await page.keyboard.press("Escape")
    await history.waitFor({ state: "hidden" })
    await page.setViewportSize({ width: 375, height: 740 })
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    const [top, bottom] = await bounds([count, amount])
    assert.ok(top.y < bottom.y && Math.abs(top.width - bottom.width) < 2)
    await button("调整布局").click()
    const apply = await button("应用布局").boundingBox()
    assert.ok(apply.y + apply.height <= 740 && apply.x + apply.width <= 375)
    await page.keyboard.press("Escape")
    assert.equal(writes.length, 4)
    await page.setViewportSize({ width: 1440, height: 900 })
    await button("展开 AI").click()
    await editor.fill("同一个趋势再放个柱状图")
    const more = await confirmEdit()
    const original = arranged.document.components.find((item) => item.id === "trend")
    const added = more.document.components.find((item) => item.chartType === "bar")
    assert.equal(added.queryId, original.queryId)
    assert.notEqual(added.id, original.id)
    assert.deepEqual(more.document.queries, arranged.document.queries)
    assert.deepEqual(more.document.components.filter((item) => item.id !== added.id), arranged.document.components)
    const checkCharts = async () => {
        await trend.locator(".recharts-line-curve").waitFor()
        await region(added.title).locator(".recharts-bar-rectangle").first().waitFor()
    }
    await checkCharts()
    assert.deepEqual((await save("撤销")).document, arranged.document)
    await region(added.title).waitFor({ state: "detached" })
    assert.deepEqual((await save("重做")).document, more.document)
    await page.reload()
    await checkCharts()
    await button("展开 AI").click()
    await editor.fill("统计里面的字段使用中文")
    const labeled = await confirmEdit()
    assert.deepEqual(labeled.document.queries, more.document.queries)
    assert.deepEqual(labeled.document.components.map(({ fieldLabels: _labels, ...item }) => item), more.document.components)
    assert.equal(labeled.document.components.filter((item) => item.fieldLabels).length, 4)
    const checkLabels = async () => {
        await checkCharts()
        assert.match(await amount.innerText(), /金额 求和 → 总金额/)
        assert.match(await count.innerText(), /用户编号 计数 → 笔数/)
        for (const chart of [trend, region(added.title)]) {
            assert.match(await chart.locator("figcaption").innerText(), /横轴 支付日期 · 纵轴 每日金额/)
            assert.doesNotMatch(await chart.innerText(), /paid_at|paid_day|daily_total/)
            assert.equal(await chart.locator("details, table").count(), 0)
            await chart.locator(".recharts-wrapper").hover()
            const tip = chart.locator("[data-chart]").getByRole("status")
            await tip.waitFor()
            assert.match(await tip.innerText(), /支付日期[\s\S]*每日金额/)
            assert.doesNotMatch(await tip.innerText(), /paid_at|paid_day|daily_total/)
        }
    }
    await checkLabels()
    assert.deepEqual((await save("撤销")).document, more.document)
    const restored = await save("重做")
    assert.deepEqual(restored.document, labeled.document)
    await page.reload()
    await checkLabels()
    await table.getByText("member-only-101", { exact: true }).waitFor()
    await button("展开 AI").click()
    await checkEditDialogue(restored, async (message, kind, needsReview) => {
        const response = page.waitForResponse(origin + "/api/assistant/turns")
        await editor.fill(message)
        if (kind === "draft") {
            const before = writes.length
            const saved = await (needsReview ? confirmEdit() : save("发送"))
            const answer = await (await response).json()
            assert.equal(!!answer.feedback?.reviewEdit, needsReview)
            assert.equal(writes.length, before + 1)
            return { block: answer.blocks.find((item) => item.kind === "draft")?.kind, saved }
        }
        await button("发送").click()
        const answer = await (await response).json()
        if (kind === "proposal") {
            const { proposal } = answer
            assert.equal(proposal?.candidate.componentId, "amount")
            assert.equal(proposal.candidate.spec.target, "total")
            await amount.getByText("12000", { exact: true }).waitFor()
            const saved = await activateProposal(page, origin, initial.id, proposal)
            await amount.getByText("12000.00", { exact: true }).waitFor()
            await button("展开 AI").click()
            return { block: "proposal", saved }
        }
        const current = await page.request.get(url, { headers: transformHeaders })
        assert.ok(current.ok())
        return { block: answer.blocks[0].kind, saved: await current.json() }
    })
    await page.reload()
    await region("每日变化").locator(".recharts-line-curve").waitFor()
    await amount.getByText("12000.00", { exact: true }).waitFor()
    assert.doesNotMatch(await amount.innerText(), /[¥￥$]|人民币|元|12,000/)
    assert.deepEqual(errors, [])
}
