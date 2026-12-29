import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableFormat(page, origin) {
    const { id, button, cell, errors } = await openTable(page, origin)
    await cell("done").waitFor()
    assert.equal(await page.locator("tbody [data-slot=badge]").count(), 0)
    await button("列设置").click()
    const settings = page.getByRole("dialog", { name: "列设置" })
    await button("设置列 status").click()
    await settings.getByText("表头设置", { exact: true }).click()
    assert.equal(await settings.getByLabel("显示格式").count(), 0)
    assert.equal(await settings.getByText(/添加映射|显示规则|显示公式/).count(), 0)
    await settings.getByLabel("显示标题").fill("进度")
    await settings.getByLabel("表头分组").fill("说明")
    await settings.getByLabel("列说明").fill("最近状态")
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + "/api/workspaces/" + id && r.request().method() === "PUT"),
        button("保存表头到工作台").click(),
    ])
    assert.equal(response.status(), 200)
    const { document } = await response.json()
    assert.deepEqual(document.components[0].columns, [{ field: "status", label: "进度", group: "说明", hint: "最近状态" }])
    await page.reload()
    await page.getByRole("columnheader", { name: "进度" }).waitFor()
    await cell("done").waitFor()
    assert.deepEqual(errors, [])
}
