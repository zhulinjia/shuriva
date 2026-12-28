import { fixtureAccess } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"

export default async function cardPeriod(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = (path, data) => page.request.post(origin + "/api/" + path, { headers, data })
    assert.ok((await post("auth/login", { username: "admin", password: "shuriva" })).ok())
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const { id } = await (await post("datasources", { name: "充值验收库", engine: "sqlite", config: { path: paymentPath } })).json()
    const source = origin + "/api/datasources/" + id
    const { preferences, tables: schema } = await (await page.request.get(source + "/schema")).json()
    const tables = [{ name: "payments", description: "一行一笔订单", columns: [
        { name: "state", description: "PAID 表示支付成功" }, { name: "paid_at", description: "支付时间" },
    ] }]
    assert.ok((await page.request.put(source + "/metadata", { headers, data: { ...preferences, tables, access:fixtureAccess(schema) } })).ok())
    const button = name => page.getByRole("button", { name, exact: true }).first()
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 充值验收库").check()
    await button("确认选择").click()
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("今天、昨天、最近7天、最近30天的成功支付订单统计")
    const response = page.waitForResponse(origin + "/api/assistant/turns")
    await button("发送").click()
    const reply = await (await response).json()
    assert.deepEqual(reply.blocks?.map(b => b.kind), ["draft"])
    const counts = [["今天", 1], ["昨天", 1], ["最近 7 天", 3], ["最近 30 天", 4]]
    const titles = counts.map(([period]) => period.replaceAll(" ", ""))
    const draft = reply.blocks[0].document
    assert.deepEqual(draft.components.map(c => c.title), titles)
    assert.equal(draft.queries[0].sql, "SELECT paid_at FROM payments WHERE state = :state")
    assert.deepEqual(draft.queries[0].parameters, {state:"PAID"})
    const verify = async () => {
        for (const [index, [, value]] of counts.entries()) {
            await page.getByRole("region", { name: titles[index], exact: true }).getByText(String(value), { exact: true }).waitFor()
        }
    }
    await verify()
    await button("修改工作台标题").click()
    const title = page.getByRole("textbox", { name: "工作台标题", exact: true })
    await title.fill("已支付订单")
    const saved = page.waitForResponse(r => r.url() === origin + "/api/workspaces" && r.request().method() === "POST")
    await title.press("Enter")
    const workspace = await (await saved).json()
    await page.waitForURL(origin + "/community?workspace=" + workspace.id)
    await page.reload()
    await verify()
}
