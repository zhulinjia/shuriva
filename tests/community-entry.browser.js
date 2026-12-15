import assert from "node:assert/strict"

export default async function communityEntry(page, origin) {
    const home = origin + "/community"
    const login = page.getByRole("heading", { name: "登录工作台" })
    for (const path of ["/", "/workspaces", "/workspaces/customer-360", "/create", "/editor", "/editor/customer-360",
        "/datasources", "/permissions", "/settings"]) {
        await page.goto(origin + path)
        await page.waitForURL(home)
        await login.waitFor()
        assert.equal(await page.getByRole("link", { name: /演示/ }).count(), 0)
    }

    await page.route(origin + "/api/auth/session", (route) => route.abort("failed"), { times: 1 })
    await page.reload()
    await page.getByRole("heading", { name: "无法连接 Shuriva 服务" }).waitFor()
    assert.equal(await page.getByRole("link").count(), 0)
    await page.getByRole("button", { name: "重试" }).click()
    await login.waitFor()
    assert.equal(page.url(), home)
}
