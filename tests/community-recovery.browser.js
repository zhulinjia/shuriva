import assert from "node:assert/strict"
import { copyFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"

export default async function communityRecovery(page, origin) {
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const headers = { origin, "x-shuriva-request": "1" }
    await page.goto(origin)
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("heading", { name: "我的工作台" }).waitFor()

    const { path } = await (await page.request.get(origin + "/test-info")).json()
    const sourceA = (await (await page.request.get(origin + "/api/datasources")).json())[0]
    // All three interactive v1 read paths use the saved document. Only the table accepts paging/sorting.
    const legacyDocument = {
        version: 1, title: "已保存的旧版组件", description: "",
        queries: [{ id: "records", datasourceId: sourceA.id, table: "records", fields: ["name"], orderBy: { field: "name", direction: "asc" }, limit: 1 }],
        components: [
            { id: "table", type: "table", title: "旧版表格", queryId: "records" },
            { id: "metric", type: "metric", title: "旧版指标", queryId: "records", field: "name" },
            { id: "detail", type: "detail", title: "旧版详情", queryId: "records" },
        ],
    }
    const legacy = await page.request.post(origin + "/api/workspaces", { headers, data: legacyDocument })
    assert.equal(legacy.status(), 201, await legacy.text())
    const legacyId = (await legacy.json()).id
    const runtimeInputs = new Map()
    const captureLegacy = (request) => {
        if (request.url().endsWith("/api/workspaces/" + legacyId + "/query")) {
            const { componentId, params } = request.postDataJSON()
            runtimeInputs.set(componentId, params)
        }
    }
    page.on("request", captureLegacy)
    await page.goto(origin + "/community?workspace=" + legacyId)
    for (const component of legacyDocument.components) {
        const block = page.locator("section").filter({ has: page.getByRole("heading", { name: component.title, exact: true }) })
        await block.getByText("Alpha", { exact: true }).waitFor()
    }
    assert.equal(runtimeInputs.get("table").offset, 0)
    assert.deepEqual(runtimeInputs.get("metric"), {})
    assert.deepEqual(runtimeInputs.get("detail"), {})
    page.off("request", captureLegacy)

    const secondFile = join(dirname(path), "second-source.sqlite")
    await copyFile(path, secondFile)
    const db = new Database(secondFile)
    try { db.prepare("UPDATE records SET name = 'B-' || name").run() } finally { db.close() }

    // The source has committed before the response is lost. Retry the same form submission.
    await button("数据源").click()
    const form = page.locator("form").filter({ has: page.getByRole("heading", { name: "连接数据库" }) })
    await form.getByLabel("名称", { exact: true }).fill("独立来源 B")
    await form.getByLabel("服务器上的数据库文件路径").fill(secondFile)
    const decline = page.waitForEvent("dialog").then((dialog) => dialog.dismiss())
    await button("设置").click()
    await decline
    assert.equal(await form.getByLabel("名称", { exact: true }).inputValue(), "独立来源 B")
    const keys = []
    let checkLocked
    const hold = new Promise((resolve) => { checkLocked = resolve })
    await page.route("**/api/datasources", async (route) => {
        if (route.request().method() !== "POST") return route.continue()
        keys.push(route.request().headers()["idempotency-key"])
        if (keys.length === 1) await hold
        const response = await route.fetch()
        assert.equal(response.status(), 201)
        if (keys.length === 1) return route.abort("failed")
        return route.fulfill({ response })
    })
    await form.getByRole("button", { name: "测试并添加" }).click()
    await form.locator("fieldset:disabled").waitFor()
    assert.equal(await form.getByLabel("名称", { exact: true }).isDisabled(), true)
    checkLocked()
    await form.getByRole("alert").waitFor()
    await form.getByRole("button", { name: "测试并添加" }).click()
    await form.getByRole("status").waitFor()
    assert.ok(keys[0])
    assert.equal(keys[0], keys[1])
    const sources = await (await page.request.get(origin + "/api/datasources")).json()
    const matching = sources.filter(({ name }) => name === "独立来源 B")
    assert.equal(matching.length, 1)

    // Automatic names follow the current file. A manually edited name survives reselection.
    await button("导入本地文件").click()
    const dialog = page.getByRole("dialog")
    const nameInput = dialog.getByLabel("数据源名称")
    const chooseCsv = async (name) => {
        const preview = page.waitForResponse((response) => response.url().endsWith("/api/file-import/preview"))
        await dialog.locator('input[type="file"]').setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from("id,name\n1,示例\n") })
        await preview
        await dialog.getByText("id", { exact: true }).first().waitFor()
    }
    await chooseCsv("orders.csv")
    assert.equal(await nameInput.inputValue(), "orders")
    await chooseCsv("customers.csv")
    assert.equal(await nameInput.inputValue(), "customers")
    await nameInput.fill("手动来源")
    await chooseCsv("sales.csv")
    assert.equal(await nameInput.inputValue(), "手动来源")
    await dialog.getByRole("button", { name: "取消" }).click()

    const queries = [sourceA.id, matching[0].id].map((datasourceId, index) => ({
        id: "q" + index, datasourceId, table: "records", fields: ["name", "status"],
        filters: [], orderBy: { field: "name", direction: "asc" }, limit: 1,
    }))
    const document = {
        version: 2, title: "独立表回归", description: "", queries,
        components: queries.map((query, i) => ({ id: "t" + i, type: "table", queryId: query.id, title: "业务表 " + i })),
    }
    const response = await page.request.post(origin + "/api/workspaces", { headers, data: document })
    assert.equal(response.status(), 201, await response.text())
    const { id } = await response.json()
    await page.goto(origin + "/community?workspace=" + id)
    const table = (index) => page.locator("section").filter({ has: page.getByRole("heading", { name: "业务表 " + index, exact: true }) })
    await table(1).getByRole("cell", { name: "B-Alpha" }).waitFor()
    await page.reload()
    await table(1).getByRole("button", { name: "下一页" }).click()
    await table(1).getByRole("cell", { name: "B-Beta" }).waitFor()

    const originalCell = await table(1).getByRole("cell", { name: "B-Beta" }).elementHandle()
    const unchangedRows = await originalCell.evaluateHandle((cell) => {
        const state = { writes: 0, observer: new MutationObserver((mutations) => { state.writes += mutations.length }) }
        state.observer.observe(cell.closest("tbody"), { subtree: true, childList: true, characterData: true })
        return state
    })

    let changed = document
    const unrelated = []
    page.on("request", (request) => {
        if (request.method() === "POST" && /\/api\/workspaces\/.*(query|preview)$/.test(request.url()) && request.postDataJSON().componentId === "t1") {
            unrelated.push(request.url())
        }
    })
    await page.route("**/api/ai/generate", (route) => route.fulfill({ json: { document: changed } }))
    await button("展开 AI").click()
    for (const [limit, lastName] of [[2, "Beta"], [3, "Gamma"]]) {
        changed = { ...document, queries: [{ ...queries[0], limit }, queries[1]] }
        await page.getByLabel("描述工作台需求").fill("只调整第一张表")
        await button("生成修改").click()
        await table(0).getByRole("cell", { name: lastName, exact: true }).waitFor()
        assert.equal(await table(1).getByRole("cell").first().innerText(), "B-Beta")
        assert.deepEqual(unrelated, [])
        assert.equal(await originalCell.evaluate((cell) => cell.isConnected), true, "B must retain its rendered row")
        assert.equal(await unchangedRows.evaluate((state) => state.writes), 0, "Editing A must not rewrite B's row contents")
    }
    await unchangedRows.evaluate((state) => state.observer.disconnect())
    await unchangedRows.dispose()
    await originalCell.dispose()
    assert.equal(await table(0).getByRole("button", { name: "下一页" }).isDisabled(), true)
    await page.context().clearCookies()
    await table(0).getByRole("button", { name: "重新查询" }).click()
    await page.getByLabel("管理员账号").waitFor()
    assert.equal(await page.getByRole("heading", { name: document.title }).count(), 0)
    return { retry: true, restored: true, unrelatedRequests: unrelated.length, expired: true }
}
