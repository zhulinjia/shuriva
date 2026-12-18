import assert from "node:assert/strict"
import { openWorkspaceCreation } from "./fixtures/workspace-navigation.js"

export default async function communityTabSession(page, origin) {
    const context = await page.context().browser().newContext()
    try {
        const account = await context.newPage()
        const login = async () => {
            await account.getByLabel("管理员账号").fill("admin")
            await account.getByLabel("密码", { exact: true }).fill("shuriva")
            await account.getByRole("button", { name: "登录", exact: true }).click()
            await account.getByRole("heading", { name: "我的工作台" }).waitFor()
        }
        await account.goto(origin + "/community")
        await login()
        const editor = await context.newPage()
        await editor.goto(origin + "/community?workspace=new")
        const prompt = editor.getByRole("textbox", { name: "描述你想完成的业务任务" })
        await prompt.fill("只属于上一个登录会话")
        await editor.getByRole("button", { name: "数据源", exact: true }).click()
        await editor.getByRole("button", { name: "添加数据源", exact: true }).click()
        await editor.getByRole("form", { name: "添加数据源" }).waitFor()
        const catalog = await context.newPage()
        await catalog.goto(origin + "/workspaces")
        await catalog.waitForURL(origin + "/community")
        await catalog.getByRole("heading", { name: "我的工作台" }).waitFor()
        assert.equal(await catalog.getByRole("link", { name: /设计演示/ }).count(), 0)

        await account.getByRole("button", { name: "退出登录" }).click()
        await editor.getByLabel("管理员账号").waitFor()
        await catalog.getByLabel("管理员账号").waitFor()

        await login()
        await openWorkspaceCreation(editor)
        assert.equal(await prompt.inputValue(), "", "Signing in again in another tab must not restore the previous prompt")
    } finally {
        await context.close()
    }
}
