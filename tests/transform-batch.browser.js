import assert from "node:assert/strict"
import { setup } from "./transform-ai.browser.js"

export default async function batchExpiry(page, origin) {
    const api = origin + "/api"
    const headers = { origin, "x-shuriva-request": "1", "x-shuriva-transforms": "6" }
    const initial = await setup(page, api, headers)
    const button = name => page.getByRole("button", { name, exact: true })
    await page.goto(origin + "/community?workspace=" + initial.id)
    await page.getByRole("cell", { name: "Alpha" }).waitFor()
    await button("展开 AI").click()
    await page.getByLabel("描述工作台需求", { exact: true }).fill("用显示脚本给列表 id 和 status 两列加前缀")
    const [turn] = await Promise.all([page.waitForResponse(api + "/assistant/turns"), button("发送").click()])
    const { proposal } = await turn.json()
    const refs = []
    const dialog = page.getByRole("dialog", { name: "核对 2 项显示脚本" })
    await dialog.waitFor()
    // Shorten the browser's preview lifetime only. Server expiry checks remain active.
    await page.route(api + "/workspaces/transforms/trial", async route => {
        refs.push(route.request().postDataJSON().proposalRef)
        const response = await route.fetch()
        const grant = await response.json()
        await route.fulfill({ response, json: refs.length === 1 ? { ...grant, ttlMs: 2000 } : grant })
    })
    await dialog.getByRole("status").filter({ hasText: "语法检查通过" }).waitFor()
    await dialog.getByRole("checkbox").last().uncheck()
    await button("试运行 1 项").click()
    await dialog.getByText("guest-only-batch-2", { exact: true }).waitFor()
    await dialog.getByText("预览授权已过期", { exact: false }).waitFor()
    assert.equal(await dialog.getByText("guest-only-batch-2", { exact: true }).count(), 0)
    const first = dialog.getByRole("checkbox").first()
    assert.ok(await first.isEnabled())
    if (await first.isChecked()) await first.uncheck()
    await first.check()
    await button("试运行 1 项").click()
    await dialog.getByText("guest-only-batch-2", { exact: true }).waitFor()
    await button("确认启用 1 项").waitFor()
    assert.deepEqual(refs, [proposal.ref, proposal.ref])
    await button("取消").click()
    await dialog.waitFor({ state: "hidden" })
    const saved = await (await page.request.get(api + "/workspaces/" + initial.id, { headers })).json()
    assert.equal(saved.revision, initial.revision)
    assert.deepEqual(saved.document, initial.document)
}
