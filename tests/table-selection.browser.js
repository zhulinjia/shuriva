import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

export default async function tableSelection(page, origin) {
    const { button, checkbox, writes, errors } = await openTable(page, origin)
    await button("选择行").click()
    await checkbox("选择第 1 行").click()
    await checkbox("选择第 3 行").click({ modifiers: ["Shift"] })
    await page.getByText("本页已选 3 / 3 行").waitFor()
    await button("反选").click()
    await page.getByText("本页已选 0 / 3 行").waitFor()
    await checkbox("选择本页全部行").click()
    await page.getByText("本页已选 3 / 3 行").waitFor()
    await button("重新查询").click()
    await page.getByText("本页已选 0 / 3 行").waitFor()
    await checkbox("选择第 1 行").click()
    await button("name").click()
    await page.getByText("本页已选 0 / 3 行").waitFor()
    await button("结束选择").click()
    assert.equal(await checkbox("选择第 1 行").count(), 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
