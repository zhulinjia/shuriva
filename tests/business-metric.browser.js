import assert from "node:assert/strict"

const button = (area, name) => area.getByRole("button", { name, exact: true })
const select = (area, name) => area.getByRole("combobox", { name, exact: true })
const text = (area, name) => area.getByRole("textbox", { name, exact: true })
const metric = page => page.getByRole("region", { name: "订单数（笔）", exact: true })

async function setup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    async function workspace(title) {
        const response = await page.request.post(origin + "/api/workspaces", {
            headers, data: {
                version: 2, title,
                queries: [{ id: "q", datasourceId: source.id, table: "records", fields: ["id", "name"] }],
                components: [{ id: "list", type: "table", title: "记录表", queryId: "q" }],
            },
        })
        assert.equal(response.status(), 201, await response.text())
        return (await response.json()).id
    }
    return { first: await workspace("工作台一"), second: await workspace("工作台二") }
}

async function manage(page, origin) {
    await page.goto(origin + "/community")
    await button(page, "数据源").click()
    await page.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
    await page.locator("main aside").getByRole("button", { name: /^orders/ }).click()
    await page.getByRole("tab", { name: "业务规则", exact: true }).click()
}

async function confirm(page, value) {
    await button(page, "确认规则").click()
    const [saved] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "PUT" && response.url().endsWith("/metadata")),
        button(page, "保存更改").click(),
    ])
    assert.ok(saved.ok(), await saved.text())
    const [rule] = (await saved.json()).semantics
    assert.equal(rule.status, "confirmed")
    assert.equal(rule.dictionary, undefined)
    assert.deepEqual(rule.metric, { fn: "count", timeField: "placed_day", filters: [{ field: "status", operator: "eq", value }] })
    await page.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
    return rule.id
}

async function defineMetric(page, origin) {
    await manage(page, origin)
    assert.equal(await select(page, "聚合方式").count(), 0)
    await select(page, "适用字段").selectOption("id")
    await text(page, "业务术语").fill("订单数")
    await text(page, "单位").fill("笔")
    await select(page, "聚合方式").selectOption("count")
    assert.equal(await text(page, "枚举字典").count(), 0)
    await select(page, "时间字段").selectOption("placed_day")
    await button(page, "添加条件").click()
    await select(page, "条件字段 1").selectOption("status")
    await button(page, "添加建议").click()
    await page.getByRole("alert").filter({ hasText: "请填写每项条件" }).waitFor()
    await text(page, "比较值 1").fill("open")
    await page.setViewportSize({ width: 390, height: 730 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await button(page, "添加建议").click()
    const id = await confirm(page, "open")
    await page.setViewportSize({ width: 1366, height: 840 })
    return id
}

async function apply(page, origin, workspace, ruleId, trend) {
    await page.goto(origin + "/community?workspace=" + workspace)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    const layout = page.getByRole("dialog", { name: /调整布局/ })
    const picker = page.getByRole("dialog", { name: "添加指标", exact: true })
    await button(page, "调整布局").click()
    for (const mode of trend ? ["value", "daily"] : ["value"]) {
        await button(layout, "添加指标").click()
        await select(picker, "已确认指标").selectOption(ruleId)
        await select(picker, "展示方式").selectOption(mode)
        assert.doesNotMatch(await picker.innerText(), /open|paid/)
        await button(picker, "添加到布局").click()
        await picker.waitFor({ state: "hidden" })
    }
    const [saved] = await Promise.all([
        page.waitForResponse(response => response.request().method() === "PUT" && response.url() === origin + "/api/workspaces/" + workspace),
        button(layout, "应用布局").click(),
    ])
    assert.ok(saved.ok(), await saved.text())
    const { document } = await saved.json()
    const bound = document.queries.filter(query => query.metricId === ruleId)
    assert.equal(bound.length, trend ? 2 : 1)
    assert.ok(bound.every(query => !query.filters.length))
    assert.doesNotMatch(JSON.stringify(document), /"open"|"paid"/)
    await metric(page).getByText("10", { exact: true }).waitFor()
    if (trend) {
        const chart = page.getByRole("region", { name: "订单数（笔）时间趋势" })
        await chart.locator("path.recharts-line-curve").waitFor()
        assert.equal(await chart.getByLabel("时间粒度", { exact: true }).inputValue(), "auto")
        assert.match(await chart.locator("figcaption").innerText(), /横轴 日期 · 纵轴 订单数（笔）/)
    }
}

export default async function businessMetric(page, origin) {
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const { first, second } = await setup(page, origin)
    const id = await defineMetric(page, origin)
    await apply(page, origin, first, id, true)
    await apply(page, origin, second, id, false)
    await manage(page, origin)
    await button(page, "编辑规则").click()
    assert.equal(await text(page, "比较值 1").inputValue(), "open")
    await text(page, "比较值 1").fill("paid")
    await button(page, "保存规则").click()
    assert.equal(await confirm(page, "paid"), id)
    for (const workspace of [first, second]) {
        await page.goto(origin + "/community?workspace=" + workspace)
        await metric(page).getByText("3", { exact: true }).waitFor()
        await page.getByRole("cell", { name: "Alpha" }).waitFor()
    }
    assert.deepEqual(errors, [])
}
