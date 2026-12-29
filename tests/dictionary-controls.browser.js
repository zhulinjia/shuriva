import { displayProposal } from "./fixtures/display-proposal.js"
import assert from "node:assert/strict"

export default async function dictionaryControls(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const queries = ["phase", "stage"].map(field => ({
        id: field, operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "records",
        fields: ["id", "name", field], sql: `SELECT id, name, status AS ${field} FROM records ORDER BY id`,
        ...(field === "phase" && { inputs: ["status"] }),
    }))
    const makeTable = (field, title) => ({
        type: "table", id: field + "_table", title, queryId: field,
        controls: [{ id: "local", field: field === "phase" ? "status" : field, label: "本表阶段", operator: "eq", valueType: "text" }],
        pageFilters: [{ id: "shared", field: field === "phase" ? "status" : field, label: "页面阶段", operator: "eq", valueType: "text" }],
    })
    const saved = await post("/api/workspaces", {
        version: 2, title: "脚本筛选", queries,
        components: [makeTable("phase", "处理记录"), makeTable("stage", "复核记录")],
    })
    const reads = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().endsWith("/" + saved.id + "/query")) reads.push(request.postDataJSON())
    })
    const region = name => page.getByRole("region", { name, exact: true })
    const first = region("处理记录")
    const second = region("复核记录")
    const field = container => container.getByRole("combobox", { name: "本表阶段" })
    const apply = () => first.getByRole("button", { name: "应用筛选", exact: true }).click()
    const row = (table, name) => table.getByRole("cell", { name, exact: true }).first()
    const sent = id => reads.findLast(read => read.componentId === id)?.params?.controls
    await page.goto(origin + "/community?workspace=" + saved.id)
    await row(first, "Alpha").waitFor()
    await displayProposal(page, origin, saved.id, "处理记录的阶段显示中文", "phase")
    await row(first, "待处理").waitFor()
    await displayProposal(page, origin, saved.id, "复核记录的阶段显示中文", "stage")
    await row(first, "待处理").waitFor()
    await row(second, "待复核").waitFor()
    await field(first).selectOption({ label: "待处理" })
    assert.equal(await field(first).inputValue(), "new")
    assert.equal(await field(second).locator('option[value="new"]').textContent(), "待复核")
    await apply()
    await row(first, "Beta").waitFor({ state: "hidden" })
    assert.deepEqual(sent("phase_table"), { local: "new" })
    assert.equal(await field(first).locator("option:checked").textContent(), "待处理")
    await row(second, "Beta").waitFor()
    await field(first).selectOption({ label: "输入其他原值" })
    await first.getByLabel("本表阶段原值").fill("done")
    await apply()
    await row(first, "已完成").waitFor()
    assert.deepEqual(sent("phase_table"), { local: "done" })
    await first.getByRole("button", { name: "清空条件", exact: true }).click()
    await row(first, "Alpha").waitFor()
    assert.equal(await field(first).inputValue(), "")
    assert.equal(await first.getByLabel("本表阶段原值").count(), 0)

    await page.setViewportSize({ width: 790, height: 850 })
    const shared = page.getByRole("combobox", { name: "页面阶段" })
    // A shared input cannot present one receiver's conflicting translation as universal.
    assert.equal(await shared.locator('option[value="new"]').count(), 0)
    await shared.selectOption({ label: "输入其他原值" })
    await page.getByLabel("页面阶段原值").fill("done")
    await page.getByRole("button", { name: "应用页面筛选" }).click()
    for (const [table, id] of [[first, "phase_table"], [second, "stage_table"]]) {
        await row(table, "Alpha").waitFor({ state: "hidden" })
        await row(table, "Beta").waitFor()
        assert.deepEqual(sent(id), { shared: "done" })
    }
    await shared.locator('option[value="done"]').filter({ hasText: "已完成" }).waitFor({ state: "attached" })
    await page.getByRole("button", { name: "清空页面筛选" }).click()
    await row(first, "Alpha").waitFor()
    await row(second, "Alpha").waitFor()
    assert.deepEqual(errors, [])
}
