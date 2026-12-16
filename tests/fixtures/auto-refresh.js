import assert from "node:assert/strict"

export async function setAutoRefresh(page, block, seconds) {
    const control = block.getByRole("button", { name: "自动刷新", exact: true })
    assert.equal(await block.getByRole("button", { name: "重新查询" }).count(), 0)
    await control.click()
    const options = { 0: "关闭", 30: "每 30 秒", 60: "每分钟", 300: "每 5 分钟" }
    const menu = page.getByRole("group", { name: "刷新间隔" })
    await menu.getByRole("button", { name: options[seconds], exact: true }).click()
    await menu.waitFor({ state: "hidden" })
}
