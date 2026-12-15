import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

// Capture only this isolated page's clipboard requests. Never read or replace the user's clipboard.
export default async function tableCopy(page, origin) {
    await page.addInitScript(() => {
        window.copies = []
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { async writeText(text) {
                if (window.denyCopy) throw new Error("denied")
                window.copies.push(text)
            } },
        })
    })
    const { button, cell, checkbox, writes, errors } = await openTable(page, origin, {
        columns: [
            { field: "id", label: "编号" },
            { field: "name", label: "姓名" },
            { field: "status", label: "状态" },
        ],
    })
    const copies = () => page.evaluate(() => window.copies)
    await button("选择行").click()
    assert.ok(await button("复制所选").isDisabled())
    await checkbox("选择第 3 行").click()
    await checkbox("选择第 1 行").click()
    await button("列设置").click()
    const sheet = page.getByRole("dialog", { name: "列设置" })
    await sheet.getByRole("checkbox", { name: "显示列 状态" }).click()
    await sheet.getByRole("button", { name: "完成", exact: true }).click()
    await sheet.waitFor({ state: "hidden" })
    assert.deepEqual(await copies(), [])
    await button("复制所选").click()
    await page.getByText("已复制 2 行及表头").waitFor()
    const tsv = "编号\t姓名\n1\tAlpha\n3\tGamma"
    assert.deepEqual(await copies(), [tsv])
    await cell("Alpha").press("Control+c")
    await page.getByText("已复制单元格").waitFor()
    await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Meta+c")
    assert.deepEqual(await copies(), [tsv, "Alpha", "Beta"])
    await page.evaluate(() => { window.denyCopy = true })
    await button("复制所选").click()
    await page.getByRole("alert").filter({ hasText: "剪贴板权限" }).waitFor()
    await button("重新查询").click()
    await page.getByText("本页已选 0 / 3 行").waitFor()
    assert.ok(await button("复制所选").isDisabled())
    assert.deepEqual(await copies(), [tsv, "Alpha", "Beta"])
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
