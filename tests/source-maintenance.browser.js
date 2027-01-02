import assert from "node:assert/strict"
import { copyFile } from "node:fs/promises"
import { dirname, join } from "node:path"

// Browser-only form assertions. Never send this stand-in configuration to a database driver.
async function checkNetworkForm(page, endpoint, engine) {
    const config = { host: "db.example.test", port: engine === "mysql" ? 3306 : 5432, user: "reader", database: "sample", ssl: false }
    if (engine === "postgresql") config.schema = "public"
    const routeDetails = route => {
        assert.equal(route.request().method(), "GET")
        return route.fulfill({ json: {
            revision: 0, connection: { engine, name: "网络库", config },
            impact: { revision: "0".repeat(64), workspaces: [] },
        } })
    }
    await page.route(endpoint, routeDetails)
    await page.getByRole("button", { name: "连接设置 迁移后连接" }).click()
    const dialog = page.getByRole("dialog")
    const field = name => dialog.getByLabel(name, { exact: true })
    const password = field("密码")
    await dialog.getByPlaceholder("留空保留原密码").waitFor()
    await password.fill("form-only")
    await field("主机").fill("other.example.test")
    assert.equal(await password.inputValue(), "")
    assert.ok(await password.evaluate(input => input.required))
    await field("使用空密码").check()
    assert.ok(await password.isDisabled())
    await field("使用 TLS 并校验证书").check()
    assert.ok(await password.isEnabled())
    assert.ok(!await field("使用空密码").isChecked())
    await password.fill("form-only")
    await field(engine === "postgresql" ? "Schema" : "用户名").fill("other")
    assert.equal(await password.inputValue(), "")
    await dialog.getByRole("button", { name: "取消" }).click()
    await page.unroute(endpoint, routeDetails)
}

export default async function sourceMaintenance(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (url, data) => {
        const response = await page.request.post(origin + url, { headers, data })
        assert.ok(response.ok(), url)
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { path, paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const target = join(dirname(path), "maintenance-copy.sqlite")
    await copyFile(path, target)
    const { id } = await post("/api/datasources", { engine: "sqlite", name: "连接验收", config: { path } })
    const document = {
        version: 3, title: "关联报表",
        queries: [{
            id: "q",
            datasourceId: id,
            table: "records",
            fields: ["id", "name"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name FROM records",
            identity: "id",
        }],
        components: [{ id: "records", type: "table", title: "记录", queryId: "q" }],
    }
    const workspace = await post("/api/workspaces", document)
    const endpoint = origin + "/api/datasources/" + id + "/connection"
    const saved = async () => (await page.request.get(endpoint)).json()
    const original = await saved()
    const directory = origin + "/community?section=sources"
    await page.goto(directory)
    const button = name => page.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    const file = dialog.getByLabel("服务器上的数据库文件路径")
    const test = button("测试连接")
    const confirm = dialog.getByLabel("确认切换到上述目标", { exact: false })
    const save = button("保存并重连")
    await button("连接设置 连接验收").click()
    await dialog.getByText("关联报表").waitFor()
    await test.click()
    await dialog.getByText("测试连接成功。").waitFor()
    await button("重新连接").click()
    await page.getByText("已重新连接。").waitFor()
    await page.getByText(/连接正常 · 上次检查/).waitFor()
    assert.deepEqual(await saved(), original)

    await page.setViewportSize({ width: 375, height: 560 })
    await button("连接设置 连接验收").click()
    await file.fill(target + ".missing")
    assert.ok(await save.isDisabled())
    await test.click()
    await dialog.getByRole("alert").waitFor()
    assert.deepEqual(await saved(), original)
    await file.fill(paymentPath)
    await test.click()
    await dialog.getByText(/当前不能切换连接/).waitFor()
    assert.ok(await save.isDisabled())
    assert.equal(await confirm.count(), 0)
    assert.deepEqual(await saved(), original)
    await file.fill(target)
    await test.click()
    await confirm.check()
    await dialog.getByLabel("数据源名称").fill("迁移后连接")
    assert.equal(await confirm.count(), 0)
    assert.ok(await save.isDisabled())
    await test.click()
    await confirm.check()
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth))
    assert.deepEqual(await saved(), original)

    const [other] = await Promise.all([
        page.waitForEvent("popup"),
        page.evaluate(url => { window.open(url, "_blank") }, directory),
    ])
    try {
        await other.getByRole("button", { name: "连接设置 连接验收" }).click()
        await other.getByRole("button", { name: "测试连接", exact: true }).click()
        await other.getByRole("dialog").getByText("测试连接成功。").waitFor()
        await other.getByRole("button", { name: "取消", exact: true }).click()
        await other.getByText(/连接正常 · 上次检查/).waitFor()
        const added = await other.request.post(origin + "/api/workspaces", {
            headers, data: { ...document, title: "另一页新增" },
        })
        assert.ok(added.ok())
        await save.click()
        await dialog.getByRole("alert").filter({ hasText: /关联工作台已变化/ }).waitFor()
        assert.ok(await save.isDisabled())
        assert.deepEqual((await saved()).connection, original.connection)
        await test.click()
        await dialog.getByText("另一页新增", { exact: true }).waitFor()
        assert.equal(await confirm.isChecked(), false)
        await confirm.check()
        await save.click()
        await button("连接设置 迁移后连接").waitFor()
        await other.getByRole("button", { name: "连接设置 迁移后连接" }).waitFor()
        assert.equal(await other.getByText(/连接正常 · 上次检查/).count(), 0)
        const updated = await saved()
        assert.ok(updated.revision > original.revision)
        assert.equal(updated.connection.name, "迁移后连接")
        assert.equal(updated.connection.config.path, target)
        await button("连接设置 迁移后连接").click()
        await dialog.getByText("关联报表").waitFor()
        assert.equal(await file.inputValue(), target)
        await button("取消").click()
    } finally {
        await other.close()
    }
    await checkNetworkForm(page, endpoint, "postgresql")
    await checkNetworkForm(page, endpoint, "mysql")
    await post("/api/workspaces/" + workspace.id + "/manage", {
        revision: workspace.revision, organizationRevision: 0, action: "trash",
    })
    await page.reload()
    await button("迁移后连接 关联的工作台 2 个").click()
    await page.getByText("关联报表（回收站）", { exact: true }).waitFor()
    assert.equal(await page.getByRole("link", { name: /关联报表/ }).count(), 0)
    await page.keyboard.press("Escape")
    await button("连接设置 迁移后连接").click()
    await dialog.getByText("关联报表（回收站）", { exact: true }).waitFor()
}
