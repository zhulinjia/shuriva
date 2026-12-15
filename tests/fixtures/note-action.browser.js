import assert from "node:assert/strict"

// Invoked only by the isolated PostgreSQL pilot. The normal browser suite has no write grant.
export default async function noteAction(page, origin) {
    assert.ok(["127.0.0.1", "localhost"].includes(new URL(origin).hostname))
    page.setDefaultTimeout(12_000)
    await page.setViewportSize({ width: 1366, height: 768 })
    const button = (name, root = page) => root.getByRole("button", { name, exact: true })
    const open = () => button("客服备注验收", page.getByRole("main")).click()
    const table = page.getByRole("region", { name: "查看详情", exact: true })
    const row = table.getByRole("row").filter({ hasText: "小林" })
    const dialog = page.getByRole("dialog")
    const field = dialog.getByRole("textbox", { name: "新备注" })
    const actions = []
    const checks = []
    const errors = []
    let turns = 0
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        const { pathname } = new URL(request.url())
        if (pathname.includes("/actions/")) actions.push(pathname.split("/").at(-1))
        if (pathname.startsWith("/api/action-executions/")) checks.push(pathname.split("/").at(-1))
        if (pathname === "/api/assistant/turns") turns++
    })
    async function assertRow(note, version) {
        await row.getByRole("cell", { name: note, exact: true }).waitFor()
        await row.getByRole("cell", { name: String(version), exact: true }).waitFor()
    }
    async function prepare() {
        await button("修改客服备注：1", row).click()
        await field.fill("已联系")
        const prepared = page.waitForResponse((response) => response.url().endsWith("/prepare"))
        await button("核对修改", dialog).click()
        const response = await prepared
        assert.ok(response.ok())
        const title = dialog.getByRole("heading", { name: "确认修改客服备注" })
        await title.waitFor()
        assert.ok(await title.evaluate((node) => node === document.activeElement))
        const preview = await response.json()
        assert.match(preview.sourceId, /^[0-9a-f-]{36}$/)
        assert.deepEqual(await dialog.locator("dd").allTextContents(), ["试点会员库" + preview.sourceId, "members · id = 1", "note", "原备注", "已联系"])
        assert.doesNotMatch(await dialog.innerText(), /查看详情|受限备注/)
        return preview.executionId
    }

    await page.goto(origin + "/community")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await open()
    await assertRow("原备注", 7)
    await button("展开 AI").click()
    await table.getByText(/预览期间不可修改客服备注/).waitFor()
    assert.ok(await button("修改客服备注", row).isDisabled())
    await button("收起 AI").click()
    await button("修改客服备注：2", table).click()
    await field.fill("   ")
    await button("核对修改", dialog).click()
    await dialog.getByRole("alert").waitFor()
    assert.deepEqual(actions, [])
    const longNote = "X".repeat(500) + "请勿立即提交"
    await field.fill(longNote)
    await button("核对修改", dialog).click()
    await dialog.getByRole("alert").waitFor()
    assert.equal(await field.inputValue(), longNote)
    assert.deepEqual(actions, [])
    await field.fill("未授权测试")
    const denied = page.waitForResponse((response) => response.url().endsWith("/prepare"))
    await button("核对修改", dialog).click()
    const refusal = await denied
    assert.equal(refusal.status(), 403)
    assert.doesNotMatch(await refusal.text(), /受限备注|未授权测试|confirmation|executionId/)
    await dialog.getByText(/当前无权修改/).waitFor()
    assert.equal(await field.inputValue(), "未授权测试")
    await button("取消", dialog).click()
    await dialog.waitFor({ state: "hidden" })

    await prepare()
    await button("返回修改", dialog).click()
    await field.waitFor()
    assert.equal(await field.inputValue(), "已联系")
    assert.ok(await field.evaluate((node) => node === document.activeElement))
    await field.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    const cancelledId = await prepare()
    const cancel = page.waitForResponse((response) => response.url().endsWith("/cancel"))
    await button("取消", dialog).click()
    assert.deepEqual(await (await cancel).json(), { state: "cancelled", executionId: cancelledId })
    await dialog.waitFor({ state: "hidden" })
    const read = page.waitForResponse((response) => response.url().endsWith("/query"))
    await button("重新查询", table).click()
    assert.ok((await read).ok())
    await assertRow("原备注", 7)
    assert.deepEqual(actions, ["prepare", "prepare", "cancel", "prepare", "cancel"])

    await page.setViewportSize({ width: 375, height: 667 })
    const executionId = await prepare()
    assert.notEqual(executionId, cancelledId)
    assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
    // Commit once, then lose the response and the first two status reads. No write is replayed.
    let committed
    await page.route("**/actions/*/execute", async (route) => {
        const response = await route.fetch()
        committed = await response.json()
        await route.abort()
    }, { times: 1 })
    await page.route("**/api/action-executions/*", (route) => route.abort(), { times: 2 })
    await button("确认修改 1 条", dialog).dblclick()
    await table.getByText(/结果待核对/).waitFor()
    assert.deepEqual(committed, { state: "succeeded", executionId })
    assert.ok(await button("修改客服备注：1", row).isDisabled())
    const stored = () => page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith("shuriva:note:")))
    assert.deepEqual((await stored()).map(([, id]) => id), [executionId])
    await button("查询状态", table).click()
    await table.getByText(/结果待核对/).waitFor()
    assert.deepEqual(checks, [executionId, executionId])
    await page.reload()
    await table.getByText("客服备注已更新。").waitFor()
    await assertRow("已联系", 8)
    assert.deepEqual(await stored(), [])
    assert.deepEqual(checks, [executionId, executionId, executionId])
    await button("返回工作台列表").click()
    await open()
    await assertRow("已联系", 8)
    assert.deepEqual(actions, ["prepare", "prepare", "cancel", "prepare", "cancel", "prepare", "execute"])
    assert.equal(turns, 0)
    assert.deepEqual(errors, [])
}

// A separate editor saves a title while the old tab still displays its confirmation.
export async function revisionConflict(page, origin, id) {
    const table = page.getByRole("region", { name: "查看详情", exact: true })
    const edit = table.getByRole("button", { name: "修改客服备注：1", exact: true })
    const dialog = page.getByRole("dialog")
    const url = origin + "/api/workspaces/" + id
    const { document: saved, revision } = await (await page.request.get(url)).json()
    const requests = []
    page.on("request", (request) => {
        if (request.url().endsWith("/execute") || request.url().includes("/api/action-executions/")) requests.push(request.method())
    })
    await edit.click()
    await dialog.getByRole("textbox").fill("旧工作台不能执行")
    await dialog.getByRole("button", { name: "核对修改" }).click()
    await dialog.getByRole("heading", { name: "确认修改客服备注" }).waitFor()
    const updated = await page.request.put(url, {
        headers: { origin, "x-shuriva-request": "1" },
        data: { revision, document: { ...saved, title: "客服备注验收新版" } },
    })
    assert.equal(updated.status(), 200)
    const denied = page.waitForResponse((res) => res.url().endsWith("/execute"))
    const status = page.waitForResponse((res) => res.url().includes("/api/action-executions/"))
    await dialog.getByRole("button", { name: "确认修改 1 条" }).click()
    assert.equal((await denied).status(), 409)
    assert.equal((await status).status(), 403)
    await table.getByText(/暂时无法核对操作/).waitFor()
    assert.ok(await edit.isDisabled())
    await page.reload()
    await edit.waitFor()
    assert.ok(await edit.isEnabled())
    await edit.click()
    await dialog.getByRole("textbox").waitFor()
    assert.equal(await dialog.getByRole("textbox").inputValue(), "")
    await dialog.getByRole("button", { name: "取消" }).click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(requests, ["POST", "GET"])
}

export async function disabled(page, revoke) {
    revoke()
    await page.reload()
    const table = page.getByRole("region", { name: "查看详情", exact: true })
    await table.getByText(/当前未开放客服备注修改/).waitFor()
    const row = table.getByRole("row").filter({ hasText: "小林" })
    await row.getByRole("cell", { name: "已联系", exact: true }).waitFor()
    assert.ok(await row.getByRole("button", { name: "修改客服备注", exact: true }).isDisabled())
}
