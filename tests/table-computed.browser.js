import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableComputed(page, origin) {
    const { button, writes, errors } = await openTable(page, origin)
    await button("计算列").click()
    const editor = page.getByRole("dialog", { name: "计算列" })
    await editor.getByLabel("列标题").fill("双倍编号")
    await editor.getByLabel("右侧字段").selectOption("0")
    const pending = page.waitForResponse((r) => r.request().method() === "PUT")
    await button("添加计算列").click()
    const saved = await pending
    assert.equal(saved.status(), 200, await saved.text())
    const { document } = await saved.json()
    assert.deepEqual(document.queries[0].fields, ["id", "name", "status"])
    assert.equal(document.components[0].computed[0].operation, "add")
    await page.getByRole("columnheader", { name: "双倍编号" }).waitFor()
    assert.equal(await button("双倍编号").count(), 0)
    await page.getByRole("row").filter({ hasText: "Gamma" }).getByRole("cell", { name: "6" }).waitFor()
    await page.reload()
    await page.getByRole("columnheader", { name: "双倍编号" }).waitFor()
    await button("计算列").click()
    await button("移除计算列 双倍编号").click()
    await page.getByRole("columnheader", { name: "双倍编号" }).waitFor({ state: "hidden" })
    await button("撤销").click()
    await page.getByRole("columnheader", { name: "双倍编号" }).waitFor()
    assert.equal(writes.length, 3)
    assert.deepEqual(errors, [])
}
