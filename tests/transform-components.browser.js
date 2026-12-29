import assert from "node:assert/strict"
import { componentScenario } from "./fixtures/transform-workspace.js"
import { proposals } from "./fixtures/transform-proposals.ts"
import { button, by, captureCopies, headers, region, text } from "./fixtures/transform-editor.js"

const tableSource = proposals.length.source

async function blockedCopy(page, table, message) {
    const cell = by(table, "cell", message).first()
    await cell.waitFor()
    assert.doesNotMatch(await table.locator("tbody").evaluate((node) => node.outerHTML), /Alpha|Beta|Gamma|=safe-/)
    assert.equal(await cell.getAttribute("data-copy-column"), null)
    const before = await page.evaluate(() => window.copies.length)
    await cell.press("Control+c")
    await by(table, "checkbox", "选择第 1 行").click()
    assert.ok(await button(table, "复制所选").isDisabled())
    assert.equal(await page.evaluate(() => window.copies.length), before)
}

async function otherSession(page, origin, workspace) {
    const context = await page.context().browser().newContext()
    try {
        const other = await context.newPage()
        other.setDefaultTimeout(10_000)
        await other.addInitScript(captureCopies)
        const login = await other.request.post(origin + "/api/auth/login", {
            headers: { ...headers, origin }, data: { username: "admin", password: "shuriva" },
        })
        assert.ok(login.ok())
        const [denied] = await Promise.all([
            other.waitForResponse((r) => r.url().endsWith("/api/workspaces/transforms/run")),
            other.goto(origin + "/community?workspace=" + workspace),
        ])
        assert.equal(denied.status(), 403)
        const payload = await denied.json()
        assert.equal(payload.code, "workspace_transform_confirmation")
        assert.equal(Object.hasOwn(payload, "source"), false)
        await blockedCopy(other, region(other, "处理列表"), "待确认处理")
        await by(region(other, "原始列表"), "cell", "Alpha").waitFor()
    } finally {
        await context.close()
    }
}

async function copyAndFilter(page, table) {
    const first = table.getByRole("row").filter({ has: by(page, "cell", "1") })
    const transformed = by(first, "cell", "=safe-5")
    await transformed.waitFor()
    assert.doesNotMatch(await first.evaluate((node) => node.outerHTML), /Alpha/)
    await transformed.press("Control+c")
    await text(table, "已复制单元格").waitFor()
    await by(table, "checkbox", "选择第 1 行").click()
    await by(table, "checkbox", "选择第 2 行").click()
    await button(table, "复制所选").click()
    await text(table, "已复制 2 行及表头").waitFor()
    assert.deepEqual(await page.evaluate(() => window.copies), [
        "'=safe-5", "id\tname\tstatus\n1\t'=safe-5\tnew\n2\t'=safe-4\tdone",
    ])
    const search = by(table, "searchbox", "搜索表格")
    await table.getByLabel("搜索范围").selectOption("name")
    await search.fill("Beta")
    await search.press("Enter")
    await first.waitFor({ state: "detached" })
    await by(table, "cell", "=safe-4").waitFor()
    await button(table, "清空搜索").click()
    await transformed.waitFor()
}

async function tableFlow(page, edit, origin, endpoint) {
    const table = region(page, "处理列表")
    const raw = by(table, "cell", "Alpha")
    const projected = by(table, "cell", "=safe-4")
    const sibling = by(region(page, "原始列表"), "cell", "Alpha")
    await raw.waitFor()
    await page.setViewportSize({ width: 390, height: 660 })
    await edit.open("处理列表", "name")
    const target = edit.dialog.getByLabel("目标字段", { exact: true })
    assert.ok(await target.evaluate((el) => document.activeElement === el), "switching fields must retain keyboard focus")
    assert.equal(await edit.dialog.locator("textarea:not([readonly])").count(), 0)
    assert.equal(await edit.activate.count(), 0)
    await edit.cancel()
    await page.waitForFunction((el) => document.activeElement === el, await button(page, "显示脚本 · 处理列表").elementHandle())
    await page.setViewportSize({ width: 1366, height: 700 })
    for (const [reply, message] of [
        [proposals.syntax, "语法"],
        [proposals.async, "只支持同步函数"],
        [proposals.multiple, "多个函数"],
        [proposals.missing, "未找到可调用的函数"],
    ]) {
        await edit.propose(reply)
        await button(edit.dialog, "检查语法").click()
        await edit.dialog.getByRole("alert").filter({ hasText: message }).waitFor()
        assert.equal(await edit.activate.count(), 0)
        await edit.cancel()
    }
    await edit.propose(proposals.length)
    await page.setViewportSize({ width: 390, height: 660 })
    assert.ok(await edit.code.evaluate(el => el.scrollHeight > el.clientHeight), "long code must scroll inside the editor")
    assert.ok(await edit.trial.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
    // Exercise client expiry with a real trial token, shortening only the advertised preview lifetime.
    await page.route(origin + "/api/workspaces/transforms/trial", async (route) => {
        const response = await route.fetch()
        const grant = await response.json()
        await route.fulfill({ response, json: { ...grant, ttlMs: 3000, expiresAt: Date.now() + 3000 } })
    }, { times: 1 })
    await edit.preview()
    await edit.dialog.getByRole("alert").filter({ hasText: "预览授权已过期" }).waitFor()
    assert.equal(await edit.activate.count(), 0, "expired trial allowed saving")
    await edit.unchanged()
    await edit.preview()
    assert.equal(await edit.dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true, "mobile overflow")
    await page.waitForFunction(() => {
        const dialog = document.querySelector('[data-slot="dialog-content"]')
        const result = dialog?.querySelector("ol li")?.getBoundingClientRect()
        return result && result.top > 0 && result.bottom < innerHeight &&
            dialog.querySelector("li").contains(document.elementFromPoint(result.x + 4, result.y + 4))
    })
    assert.ok(await edit.activate.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
    await text(edit.dialog, "=safe-4").waitFor()
    assert.equal(await edit.code.isEditable(), false)
    await edit.cancel()
    await page.setViewportSize({ width: 1366, height: 700 })
    await edit.unchanged()
    await raw.waitFor()
    await edit.preview(proposals.length)
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "PUT") return route.continue()
        await route.fulfill({ status: 422, json: { error: "本次保存被拒绝" } })
    }, { times: 1 })
    await edit.activate.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "本次保存被拒绝" }).waitFor()
    assert.equal(await edit.activate.count(), 0)
    // A tab switch releases the entire proposal, including its source and trial.
    await Promise.all([
        page.waitForResponse(origin + "/api/assistant/transform-cancel"),
        page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
    ])
    await edit.dialog.waitFor({ state: "hidden" })
    assert.equal(await edit.code.count(), 0)
    await edit.unchanged()
    const installed = await edit.apply(proposals.length)
    assert.equal(installed.document.components[0].transforms[0].target, "name")
    await projected.waitFor()
    await sibling.waitFor()
    await copyAndFilter(page, table)
    await otherSession(page, origin, installed.id)
    await page.reload()
    await projected.waitFor()
    await sibling.waitFor()

    const sourceEndpoint = origin + "/api/workspaces/transforms/source"
    await page.route(sourceEndpoint, (route) => route.fulfill({ status: 503, json: { error: "暂时无法载入" } }), { times: 1 })
    await edit.open("处理列表", "name")
    await edit.dialog.getByRole("alert").filter({ hasText: "暂时无法载入" }).waitFor()
    assert.ok(!await edit.code.isEditable() && await edit.trial.isDisabled())
    await button(edit.dialog, "重新加载").click()
    await edit.loaded(tableSource)
    const fields = edit.dialog.getByLabel("目标字段", { exact: true })
    await fields.selectOption("status")
    assert.equal(await edit.code.count(), 0)
    await edit.dialog.getByText(/此字段尚未绑定显示脚本/).waitFor()
    await fields.selectOption("name")
    await edit.loaded(tableSource)
    await edit.unchanged()
    await edit.cancel()
    await edit.propose(proposals.replace)
    await edit.dialog.getByText(/原配置.*单个值.*name/).waitFor()
    await edit.dialog.getByText(/新配置.*同一行.*文本/).waitFor()
    await edit.trial.click()
    await button(edit.dialog, "确认替换并启用").waitFor()
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["Alpha new", "Beta done", "Gamma new"])
    const results = await edit.dialog.locator("ol").boundingBox()
    const source = await edit.code.boundingBox()
    assert.ok(results.x > source.x + source.width && Math.abs(results.y - source.y) < 4, "desktop preview beside code")
    assert.equal(await edit.activate.count(), 0)
    await edit.cancel()
    await edit.unchanged()
    await edit.open("处理列表", "name")
    await edit.loaded(tableSource)
    assert.equal(await edit.code.inputValue(), tableSource)
    await edit.cancel()
    await edit.propose(proposals.error)
    const report = page.waitForResponse(endpoint + "/logs/runtime")
    await edit.trial.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "试运行失败" }).waitFor()
    const event = await report
    assert.ok(event.ok())
    assert.deepEqual(event.request().postDataJSON(), { revision: installed.revision, code: "script_trial_failure", componentId: "list" })
    const logs = await (await page.request.get(endpoint + "/logs?kind=runtime")).json()
    assert.ok(logs.items.some(item => item.code === "script_trial_failure"))
    assert.doesNotMatch(JSON.stringify(logs), /private-error|Alpha|Beta|Gamma|transform\(/)
    assert.doesNotMatch(await edit.dialog.getByRole("alert").innerText(), /private-error/)
    assert.equal(await edit.activate.count(), 0)
    await edit.cancel()
    await projected.waitFor()
    await edit.unchanged()

    const search = by(table, "searchbox", "搜索表格")
    await search.fill("unmatched-record")
    await search.press("Enter")
    await table.getByText("没有符合条件的数据。").waitFor()
    await edit.open("处理列表", "name")
    await edit.loaded(tableSource)
    await edit.trial.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "为空" }).waitFor()
    assert.equal(await edit.activate.count(), 0)
    await edit.cancel()
    await button(table, "清空搜索").click()
    await projected.waitFor()

    await edit.open("处理列表", "name")
    const [pause] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/workspaces/transforms/pause")),
        button(edit.dialog, "暂停脚本").click(),
    ])
    assert.equal(pause.status(), 200)
    await edit.dialog.getByRole("status").filter({ hasText: "脚本已暂停" }).waitFor()
    await edit.cancel()
    await blockedCopy(page, table, "已暂停处理")
    await edit.unchanged()
    await page.reload()
    await by(table, "cell", "已暂停处理").first().waitFor()
    await edit.open("处理列表", "name")
    await button(edit.dialog, "移除脚本").click()
    await edit.unchanged()
    // Once sent, a write cannot be cancelled by switching tabs. Hold the reply through invalidation.
    let locked = false
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "PUT") return route.continue()
        const response = await route.fetch()
        await page.evaluate(async () => {
            document.dispatchEvent(new Event("visibilitychange"))
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        locked = await button(edit.dialog, "取消").isDisabled()
            && await button(edit.dialog, "暂停脚本").isDisabled()
            && await edit.dialog.getByLabel("目标字段").isDisabled()
        await route.fulfill({ response })
    }, { times: 1 })
    const removed = await edit.write(button(edit.dialog, "确认移除"))
    assert.ok(locked, "in-flight removal must keep the dialog locked until the response is received")
    assert.equal(removed.document.components[0].transforms, undefined)
    await raw.waitFor()
    return installed.revision
}

async function historyFlow(page, edit, revision) {
    await button(page, "版本历史").click()
    const history = by(page, "dialog", "版本历史")
    await button(history, "查看版本 " + revision).click()
    const preview = region(history, "处理列表")
    await by(preview, "cell", "待确认处理").first().waitFor()
    assert.doesNotMatch(await preview.locator("tbody").innerText(), /Alpha|=safe-/)
    await button(history, "预览脚本 · 处理列表").click()
    await by(preview, "cell", "=safe-4").waitFor()
    await edit.unchanged()
    await edit.write(button(history, "恢复并启用脚本"))
    await history.waitFor({ state: "hidden" })
    const table = region(page, "处理列表")
    await by(table, "cell", "=safe-4").waitFor()
    await button(page, "撤销").click()
    await edit.write(button(page, "恢复配置并暂停脚本"))
    await by(table, "cell", "Alpha").waitFor()
    await button(page, "重做").click()
    await edit.write(button(page, "恢复配置并暂停脚本"))
    await by(table, "cell", "已暂停处理").first().waitFor()
    await edit.open("处理列表", "name")
    await edit.loaded(tableSource)
    await edit.preview()
    await edit.write(edit.activate, "PUT", 0)
    await by(table, "cell", "=safe-4").waitFor()
}

export default function transformComponents(page, origin) {
    return componentScenario(page, origin, async (edit, endpoint) => {
        const revision = await tableFlow(page, edit, origin, endpoint)
        console.log("Trial, cancel, copy, search, failure, reload, pause and remove passed")
        await historyFlow(page, edit, revision)
        console.log("Version preview, restore, undo, redo and reactivation passed")
    })
}
