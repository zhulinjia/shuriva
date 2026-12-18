import assert from "node:assert/strict"

export default async function activity(page, origin) {
    page.setDefaultTimeout(12000)
    const other = await page.context().browser().newContext()
    try {
        const login = client => client.post(origin + "/api/auth/login", {
            headers: { origin, "x-shuriva-request": "1" }, data: { username: "admin", password: "shuriva" },
        })
        assert.ok((await login(other.request)).ok())
        assert.ok((await login(page.request)).ok())
        await page.goto(origin)
        const button = name => page.getByRole("button", { name, exact: true })
        await button("实例与会话").click()
        const dialog = page.getByRole("dialog", { name: "实例与会话" })
        await dialog.getByText("有效会话 2 个").waitFor()
        await dialog.getByText("登录", { exact: true }).first().waitFor()
        await dialog.getByText(/今日模型用量/).waitFor()
        await button("退出其他会话").click()
        await button("取消").click()
        const session = origin + "/api/auth/session"
        assert.equal((await other.request.get(session)).status(), 200)
        await button("退出其他会话").click()
        await button("确认退出").click()
        await dialog.getByText("有效会话 1 个").waitFor()
        await dialog.getByText("撤销其他会话").waitFor()
        assert.equal((await other.request.get(session)).status(), 401)
        assert.equal((await page.request.get(session)).status(), 200)
        await page.setViewportSize({ width: 360, height: 570 })
        await dialog.waitFor()
        assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
        await button("打开导航").click()
        await button("实例与会话").click()
        await dialog.getByText("有效会话 1 个").waitFor()
    } finally {
        await other.close()
    }
}
