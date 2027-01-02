import assert from "node:assert/strict"

export async function checkMainNavigation(page, active) {
    const menu = page.getByRole("list", { name: "主导航", exact: true })
    await menu.waitFor()
    const items = await menu.getByRole("button").evaluateAll(buttons => buttons.map(button => ({
        name: button.getAttribute("aria-label"),
        active: button.hasAttribute("data-active"),
        top: button.getBoundingClientRect().top,
    })))
    assert.deepEqual(items.map(item => item.name), ["我的工作台", "数据源", "模型服务", "AI 执行日志"])
    assert.deepEqual(items.filter(item => item.active).map(item => item.name), [active])
    return items.map(item => item.top)
}

export async function openWorkspaceCreation(page) {
    const menu = page.getByRole("list", { name: "主导航", exact: true })
    await menu.getByRole("button", { name: "我的工作台", exact: true }).click()
    await page.locator("#main-content").getByRole("button", { name: "创建工作台", exact: true }).click()
}
