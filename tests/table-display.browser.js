import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"
import { captureCopies } from "./fixtures/transform-editor.js"
import { displayProposal } from "./fixtures/display-proposal.js"

export default async function tableDisplay(page, origin) {
    page.setDefaultTimeout(12_000)
    await page.addInitScript(captureCopies)
    const { id, checkbox, button, cell, errors } = await openTable(page, origin)
    await button("显示脚本 · 记录表").click()
    const dialog = page.getByRole("dialog", { name: "显示脚本", exact: true })
    await dialog.getByText(/尚未绑定显示脚本/).waitFor()
    assert.equal(await dialog.getByLabel("脚本源码").count(), 0)
    assert.equal(await dialog.getByRole("button", { name: "试运行" }).count(), 0)
    await dialog.getByRole("button", { name: "取消" }).click()
    await dialog.waitFor({ state: "hidden" })
    const first = await displayProposal(page, origin, id, "在记录表中用绿色徽标展示状态", "status", { repeat: true })
    const rendered = cell("<b>done</b>")
    await rendered.waitFor()
    assert.equal(await rendered.locator("b").count(), 0)
    assert.equal(await rendered.locator("[data-slot=badge] svg").count(), 1)
    assert.equal(await rendered.getAttribute("title"), "<b>done</b>")
    await rendered.press("Control+c")
    await checkbox("选择第 2 行").click()
    await button("复制所选").click()
    await page.waitForFunction(() => window.copies.length === 2)
    assert.deepEqual(await page.evaluate(() => window.copies), ["<b>done</b>", "id\tname\tstatus\n2\tBeta\t<b>done</b>"])
    await button("清空选择").click()
    const second = await displayProposal(page, origin, id, "记录表状态只保留文字", "status")
    assert.equal(second.revision, first.revision + 1)
    await cell("状态-done").waitFor()
    assert.equal(await page.locator("tbody [data-slot=badge]").count(), 0)
    await page.reload()
    await cell("状态-done").waitFor()
    assert.equal(await rendered.count(), 0)
    assert.deepEqual(errors, [])
}
