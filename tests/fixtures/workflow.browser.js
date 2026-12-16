import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { parse } from "csv-parse/sync"

function controls(page, origin) {
    assert.ok(["127.0.0.1", "localhost"].includes(new URL(origin).hostname))
    assert.equal(new URL(page.url()).origin, origin)
    const table = page.getByRole("region", { name: "支付记录", exact: true })
    const button = (name, root = table) => root.getByRole("button", { name, exact: true })
    const dialog = page.getByRole("dialog")
    return { button, table, dialog }
}

// These tests run only on the isolated, explicitly granted workflow fixture.
export async function testExport(page, origin) {
    const { table, dialog, button } = controls(page, origin)
    const actions = []
    const downloads = []
    function observe(request) {
        const { pathname } = new URL(request.url())
        if (pathname.includes("/export/")) actions.push(pathname.split("/").at(-1))
        if (pathname === "/api/action-downloads") downloads.push(request)
    }
    page.on("request", observe)
    async function review(offset, count, pageSize) {
        const pending = page.waitForResponse((res) => res.url().endsWith("/export/prepare"))
        await button("导出当前页").click()
        const response = await pending
        assert.equal(response.status(), 200)
        assert.equal(response.request().postDataJSON().params.offset, offset)
        assert.deepEqual(response.request().postDataJSON().params.table, pageSize ? { pageSize } : undefined)
        const preview = await response.json()
        await dialog.getByRole("heading", { name: "确认导出当前页" }).waitFor()
        assert.deepEqual((await dialog.locator("dd").allTextContents()).slice(0, 4), [
            "结算验收库" + preview.sourceId, "payments", "id、buyer", `从第 ${offset + 1} 条开始，共 ${count} 条`,
        ])
        assert.doesNotMatch(await dialog.innerText(), /internal|不可导出/)
        assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
        return preview
    }
    async function download(preview) {
        const event = page.waitForEvent("download")
        await button("确认下载 CSV", dialog).dblclick()
        const file = await event
        assert.match(file.suggestedFilename(), /\.csv$/)
        const bytes = await readFile(await file.path())
        assert.equal(bytes.length, preview.byteCount)
        assert.doesNotMatch(bytes.toString(), /internal|不可导出/)
        await dialog.waitFor({ state: "hidden" })
        return parse(bytes, { bom: true })
    }

    await table.getByRole("cell", { name: "阿岚" }).waitFor()
    await button("展开 AI", page).click()
    await table.getByText(/预览期间不可导出/).waitFor()
    assert.ok(await button("导出当前页").isDisabled())
    await button("收起 AI", page).click()
    await review(0, 2)
    await button("取消", dialog).click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(actions, ["prepare"])
    assert.equal(downloads.length, 0)
    const first = await download(await review(0, 2))
    assert.deepEqual(first.slice(0, 2), [["id", "buyer"], ["1", "阿岚"]])
    assert.equal(first.length, 3)
    assert.equal(first[2][0], "2")
    assert.ok(!first[2][1].startsWith("="))
    await button("下一页").click()
    await table.getByRole("cell", { name: "小河" }).waitFor()
    const viewport = page.viewportSize()
    await page.setViewportSize({ width: 375, height: 667 })
    assert.deepEqual(await download(await review(2, 1)), [["id", "buyer"], ["3", "小河"]])
    if (viewport) await page.setViewportSize(viewport)
    assert.deepEqual(actions, ["prepare", "prepare", "execute", "prepare", "execute"])
    assert.equal(downloads.length, 2)
    for (const request of downloads) {
        assert.equal(request.url(), origin + "/api/action-downloads")
        assert.equal(request.method(), "POST")
        assert.deepEqual(Object.keys(request.postDataJSON()), ["token"])
    }
    page.off("request", observe)
    // A larger page must pass both server validation and the client-side preview check.
    await table.getByLabel("每页条数").selectOption("10")
    await table.locator("tbody tr").nth(2).waitFor()
    assert.equal((await review(0, 3, 10)).rowCount, 3)
    await button("取消", dialog).click()
    await dialog.waitFor({ state: "hidden" })
}

export async function testOversizedExport(page, origin) {
    const { table, dialog, button } = controls(page, origin)
    await table.locator("tbody tr").nth(5).waitFor()
    const details = table.locator("tbody tr").first().locator("details")
    const summary = details.locator("summary")
    await summary.waitFor()
    assert.equal(await details.getAttribute("open"), null)
    await summary.click()
    await details.getByText(/^1 \/ \d+$/).waitFor()
    assert.ok((await details.locator("pre").innerText()).length < 180_000)
    await button("下段", details).click()
    await details.getByText(/^2 \/ \d+$/).waitFor()
    await button("上段", details).click()
    await details.getByText(/^1 \/ \d+$/).waitFor()
    await summary.click()
    await button("列设置").click()
    await dialog.getByRole("checkbox", { name: "显示列 buyer" }).click()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    const prepare = () => page.waitForResponse((res) => res.url().endsWith("/export/prepare"))
    const initial = prepare()
    await button("导出当前页").click()
    const response = await initial
    assert.equal(response.status(), 200)
    const options = await response.json()
    assert.equal(options.reason, "export_limit")
    assert.equal("confirmation" in options, false)
    await dialog.getByText(/全部获准字段合计超过/).waitFor()
    assert.doesNotMatch(await dialog.innerText(), /internal|不可导出/)
    const id = dialog.getByRole("checkbox", { name: "id", exact: true })
    const buyer = dialog.getByRole("checkbox", { name: /buyer.*表格已隐藏/ })
    assert.ok(await id.isChecked())
    assert.ok(!(await buyer.isChecked()))
    await id.click()
    assert.ok(await button("核对所选字段", dialog).isDisabled())
    await buyer.click()
    const oversized = prepare()
    await button("核对所选字段", dialog).click()
    assert.equal((await oversized).status(), 400)
    await dialog.getByRole("alert").filter({ hasText: "所选字段仍超过" }).waitFor()
    assert.equal(await button("确认下载 CSV", dialog).count(), 0)
    await buyer.click()
    await id.click()
    const pending = prepare()
    await button("核对所选字段", dialog).click()
    const checked = await pending
    assert.equal(checked.status(), 200)
    assert.deepEqual(checked.request().postDataJSON().columns, ["id"])
    const event = page.waitForEvent("download")
    await button("确认下载 CSV", dialog).click()
    const bytes = await readFile(await (await event).path())
    assert.deepEqual(parse(bytes, { bom: true }), [["id"], ["1"], ["2"], ["3"], ["4"], ["5"], ["6"]])
    await dialog.waitFor({ state: "hidden" })
}

export async function testSelectedExport(page, origin) {
    const { table, dialog, button } = controls(page, origin)
    await table.getByRole("cell", { name: "阿岚" }).waitFor()
    await table.getByRole("checkbox", { name: "选择第 2 行" }).click()
    const prepare = () => page.waitForResponse((res) => res.url().endsWith("/export/prepare"))
    const first = prepare()
    await button("导出选中行（1）").click()
    const reviewed = await first
    assert.equal(reviewed.status(), 200)
    const input = reviewed.request().postDataJSON()
    assert.deepEqual(input.selection.indices, [1])
    assert.match(input.selection.snapshot, /^[0-9a-f]{64}$/)
    assert.doesNotMatch(JSON.stringify(input), /阿岚|internal|不可导出|=2\+3/)
    await dialog.getByRole("heading", { name: "确认导出选中行" }).waitFor()
    await dialog.getByText(/当前页选中的 1 条（本页第 2 行）/).waitFor()
    await dialog.getByText(/选择导出字段/).click()
    assert.doesNotMatch(await dialog.innerText(), /internal|不可导出/)
    await dialog.getByRole("checkbox", { name: "id", exact: true }).click()
    assert.equal(await button("确认下载 CSV", dialog).count(), 0)
    const next = prepare()
    await button("核对所选字段", dialog).click()
    const checked = await next
    assert.equal(checked.status(), 200)
    const subset = checked.request().postDataJSON()
    assert.notEqual(subset.idempotencyKey, input.idempotencyKey)
    assert.deepEqual(subset.selection, input.selection)
    assert.deepEqual(subset.columns, ["buyer"])
    const event = page.waitForEvent("download")
    await button("确认下载 CSV", dialog).click()
    const file = await event
    const bytes = await readFile(await file.path())
    assert.deepEqual(parse(bytes, { bom: true }), [["buyer"], ["'=2+3"]])
    await dialog.waitFor({ state: "hidden" })
    await button("下一页").click()
    await table.getByRole("cell", { name: "小河" }).waitFor()
    await button("导出当前页").waitFor()
}

export async function testPendingRefund(page, origin) {
    const { table } = controls(page, origin)
    const first = table.getByRole("button", { name: "申请退款（沙箱）：1" })
    await first.waitFor()
    const original = await table.locator("table").elementHandle()
    // Return the real preflight late, even if the browser has already cancelled it.
    await page.evaluate(() => {
        const originalFetch = window.fetch.bind(window)
        const hold = Promise.withResolvers()
        window.fetch = async (input, init) => {
            if (!String(input).endsWith("/refund/prepare")) return originalFetch(input, init)
            window.fetch = originalFetch
            const response = await originalFetch(input, { ...init, signal: undefined })
            window.latePreview = { signal: init.signal, release: hold.resolve }
            await hold.promise
            return response
        }
    })
    await first.click()
    await page.waitForFunction(() => "latePreview" in window)
    const release = Promise.withResolvers()
    await page.route("**/api/workspaces/*/query", async (route) => {
        await release.promise
        await route.continue()
    })
    try {
        await table.getByRole("button", { name: "下一页" }).click()
        await table.locator('table[aria-busy="true"] tbody[inert]').waitFor()
        await page.waitForFunction(() => window.latePreview.signal.aborted)
        await page.evaluate(async () => {
            window.latePreview.release()
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        })
        assert.equal(await page.getByRole("dialog").count(), 0)
        assert.ok(await original.evaluate((node) => node.isConnected))
        assert.ok(await table.locator('[aria-label="申请退款（沙箱）：1"]').isDisabled())
    } finally {
        release.resolve()
    }
    await table.getByRole("cell", { name: "小河" }).waitFor()
    assert.ok(await original.evaluate((node) => node.isConnected))
    assert.equal(await page.getByRole("dialog").count(), 0)
    const search = table.getByLabel("搜索表格")
    await search.fill("阿岚")
    await search.press("Enter")
    await table.getByText(/当前查询条件不支持业务操作/).waitFor()
    await table.getByRole("cell", { name: "阿岚" }).waitFor()
    assert.equal(await first.count(), 0)
    assert.ok(await original.evaluate((node) => node.isConnected))
    await table.getByRole("button", { name: "清空搜索" }).click()
    await first.waitFor()
    assert.ok(await original.evaluate((node) => node.isConnected))
    await table.getByLabel("每页条数").selectOption("10")
    await table.getByRole("cell", { name: "小河" }).waitFor()
    const prepared = page.waitForResponse(response => response.url().endsWith("/refund/prepare"))
    await table.getByRole("button", { name: "申请退款（沙箱）：3" }).click()
    const response = await prepared
    assert.equal(response.status(), 200)
    assert.deepEqual(response.request().postDataJSON().params.table, { pageSize: 10 })
    await page.getByRole("dialog").getByRole("button", { name: "取消", exact: true }).click()
}

export async function testRefund(page, origin) {
    const { table, dialog, button } = controls(page, origin)
    const actions = []
    const checks = []
    const stored = () => page.evaluate(() => Object.entries(sessionStorage)
        .filter(([key]) => key.startsWith("shuriva:refund:")).map(([, value]) => value))
    function observe(request) {
        const { pathname } = new URL(request.url())
        if (pathname.includes("/refund/")) actions.push(pathname.split("/").at(-1))
        if (pathname.startsWith("/api/refund-executions/")) checks.push(pathname.split("/").at(-1))
    }
    page.on("request", observe)
    const row = table.getByRole("row").filter({ hasText: "阿岚" })
    const edit = button("申请退款（沙箱）：1", row)
    async function review() {
        const pending = page.waitForResponse((res) => res.url().endsWith("/refund/prepare"))
        await edit.click()
        const response = await pending
        assert.equal(response.status(), 200)
        const preview = await response.json()
        await dialog.getByRole("heading", { name: "确认申请退款（沙箱）" }).waitFor()
        assert.deepEqual(await dialog.locator("dd").allTextContents(), ["结算验收库" + preview.sourceId, "payments · id = 1"])
        assert.ok(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1))
        assert.doesNotMatch(await dialog.innerText(), /internal|不可导出|已退款/)
        return preview.executionId
    }

    await row.waitFor()
    await button("展开 AI", page).click()
    await table.getByText(/预览期间不可申请退款/).waitFor()
    assert.ok(await button("申请退款（沙箱）", row).isDisabled())
    await button("收起 AI", page).click()
    const cancelled = await review()
    await button("取消", dialog).click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(actions, ["prepare"])
    assert.deepEqual(await stored(), [])

    const viewport = page.viewportSize()
    await page.setViewportSize({ width: 375, height: 667 })
    const id = await review()
    assert.notEqual(id, cancelled)
    const result = page.waitForResponse((res) => res.url().endsWith("/refund/execute"))
    await button("确认提交申请", dialog).dblclick()
    assert.deepEqual(await (await result).json(), { state: "unknown", executionId: id })
    const unknown = table.getByText(/沙箱退款申请结果待核对/)
    await unknown.waitFor()
    assert.ok(await edit.isDisabled())
    assert.ok(await button("导出当前页").isEnabled())
    assert.deepEqual(await stored(), [id])
    if (viewport) await page.setViewportSize(viewport)
    await page.reload()
    await unknown.waitFor()
    assert.deepEqual(checks, [])
    assert.ok((await unknown.innerText()).includes(id))
    assert.ok(await edit.isDisabled())

    // Only these two status replies are injected. Dispatch and the final reconciliation hit the sandbox.
    const check = button("查询退款申请状态")
    for (const status of [403, 409]) {
        await page.route("**/api/refund-executions/*", (route) =>
            route.fulfill({ status, json: { error: "暂时无法核对状态。" } }), { times: 1 })
        await check.click()
        await (status === 403 ? table.getByText(/暂时无法核对退款申请/) : unknown).waitFor()
        assert.deepEqual(await stored(), [id])
        assert.ok(await edit.isDisabled())
        assert.doesNotMatch(await table.innerText(), /已受理|已退款/)
    }
    const accepted = page.waitForResponse((res) => res.url().endsWith("/refund-executions/" + id))
    await check.click()
    assert.deepEqual(await (await accepted).json(), { state: "accepted", executionId: id })
    await table.getByText(/沙箱已受理退款申请，未发生真实退款/).waitFor()
    assert.doesNotMatch(await table.innerText(), /已退款|退款完成/)
    assert.deepEqual(await stored(), [])
    assert.deepEqual(checks, [id, id, id])
    assert.deepEqual(actions, ["prepare", "prepare", "execute"])
    page.off("request", observe)
}
