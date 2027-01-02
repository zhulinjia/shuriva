import { grantFixture } from "./fixtures/browser-access.js"
import { draftReply } from "./fixtures/browser-assistant-reply.js"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"
import assert from "node:assert/strict"
import { copyFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import Database from "better-sqlite3"

export default async function communityRecovery(page, origin) {
    await page.clock.install()
    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const headers = { origin, "x-shuriva-request": "1" }
    await page.goto(origin)
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("heading", { name: "我的工作台" }).waitFor()

    const { path } = await (await page.request.get(origin + "/test-info")).json()
    const sourceA = (await (await page.request.get(origin + "/api/datasources")).json())[0]
    // All three component read paths use the saved document. Only the table accepts paging/sorting.
    const sharedDocument = {
        version: 3, title: "共享查询组件", description: "",
        queries: [{
            id: "records",
            datasourceId: sourceA.id,
            table: "records",
            fields: ["name"],
            limit: 1,
            operation: { id: "data.query", version: 2 },
            sql: "SELECT name FROM records ORDER BY name ASC",
        }],
        components: [
            { id: "table", type: "table", title: "共享查询表格", queryId: "records" },
            { id: "metric", type: "metric", title: "共享查询指标", queryId: "records", field: "name" },
            { id: "detail", type: "detail", title: "共享查询详情", queryId: "records" },
        ],
    }
    const shared = await page.request.post(origin + "/api/workspaces", { headers, data: sharedDocument })
    assert.equal(shared.status(), 201, await shared.text())
    const sharedId = (await shared.json()).id
    const runtimeInputs = new Map()
    const captureShared = (request) => {
        if (request.headers()["x-shuriva-page-info"] === "total") return
        if (request.url().endsWith("/api/workspaces/" + sharedId + "/query")) {
            const { componentId, params } = request.postDataJSON()
            runtimeInputs.set(componentId, params)
        }
    }
    page.on("request", captureShared)
    await page.goto(origin + "/community?workspace=" + sharedId)
    for (const component of sharedDocument.components) {
        const block = page.locator("section").filter({ has: page.getByRole("heading", { name: component.title, exact: true }) })
        await block.getByText("Alpha", { exact: true }).waitFor()
    }
    await page.getByText("共 3 条", { exact: true }).waitFor()
    assert.equal(runtimeInputs.get("table").offset, 0)
    assert.equal(runtimeInputs.get("table").orderBy, undefined, "SQL sort must remain a document binding")
    assert.deepEqual(runtimeInputs.get("metric"), {})
    assert.deepEqual(runtimeInputs.get("detail"), {})
    page.off("request", captureShared)

    const secondFile = join(dirname(path), "second-source.sqlite")
    await copyFile(path, secondFile)
    const db = new Database(secondFile)
    try { db.prepare("UPDATE records SET name = 'B-' || name").run() } finally { db.close() }

    await button("数据源").click()
    await button("添加数据源").click()
    const form = page.getByRole("form", { name: "添加数据源" })
    const type = form.getByLabel("类型")
    const dialog = page.getByRole("dialog")
    const closeDrawer = async () => {
        await page.keyboard.press("Escape")
        await form.waitFor({ state: "hidden" })
    }
    const openSettings = async () => {
        await closeDrawer()
        await button("模型服务").click()
        await page.getByRole("heading", { name: "AI 设置" }).waitFor()
        assert.equal(await dialog.count(), 0)
    }
    await type.selectOption("postgresql")
    await type.selectOption("mysql")
    await openSettings()
    await button("数据源").click()
    await button("添加数据源").click()
    await type.selectOption("postgresql")
    await form.getByLabel("端口").fill("5444")
    await type.selectOption("mysql")
    assert.equal(await form.getByLabel("端口").inputValue(), "3306")
    await type.selectOption("postgresql")
    assert.equal(await form.getByLabel("端口").inputValue(), "5444")
    await form.getByLabel("端口").fill("5432")
    await form.getByLabel("使用 TLS 并校验证书").check()
    await form.getByLabel("使用 TLS 并校验证书").uncheck()
    const password = form.getByLabel("密码", { exact: true })
    await password.fill("fixture-only")
    await type.selectOption("mysql")
    assert.equal(await password.inputValue(), "")
    await type.selectOption("postgresql")
    await closeDrawer()
    await button("查看结构").click()
    await button("返回数据源").click()
    await button("添加数据源").click()
    assert.equal(await password.inputValue(), "fixture-only")
    await closeDrawer()
    await button("模型服务").click()
    await dialog.getByRole("button", { name: "继续编辑" }).click()
    await button("添加数据源").click()
    await password.clear()
    await type.selectOption("sqlite")
    await form.getByLabel("名称", { exact: true }).fill("临时名称")
    await form.getByLabel("名称", { exact: true }).clear()
    await openSettings()

    // The source has committed before the response is lost. Retry the same form submission.
    await button("数据源").click()
    await button("添加数据源").click()
    await form.getByLabel("名称", { exact: true }).fill("独立来源 B")
    // grantFixture uses the unanalysed schema's automatic, value-free permissions.
    await form.getByRole("checkbox", { name: "AI 自动分析与补全" }).uncheck()
    await form.getByLabel("服务器上的数据库文件路径").fill(secondFile)
    await closeDrawer()
    await button("模型服务").click()
    await dialog.getByRole("button", { name: "继续编辑" }).click()
    await button("添加数据源").click()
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
    try {
        await form.locator("fieldset:disabled").waitFor()
        assert.equal(await form.getByLabel("名称", { exact: true }).isDisabled(), true)
        await page.keyboard.press("Escape")
        assert.ok(await form.isVisible())
        assert.equal(await dialog.count(), 1, "Saving locks the connection drawer")
    } finally {
        checkLocked()
    }
    await form.getByRole("alert").waitFor()
    await form.getByRole("button", { name: "测试并添加" }).click()
    await page.getByText("连接已添加。", { exact: true }).waitFor()
    await button("添加数据源").click()
    assert.ok(keys[0])
    assert.equal(keys[0], keys[1])
    const sources = await (await page.request.get(origin + "/api/datasources")).json()
    const matching = sources.filter(({ name }) => name === "独立来源 B")
    assert.equal(matching.length, 1)

    // Automatic names follow the current file. A manually edited name survives reselection.
    await form.getByLabel("类型").selectOption("file")
    const nameInput = form.getByLabel("数据源名称")
    const chooseCsv = async (name) => {
        const preview = page.waitForResponse((response) => response.url().endsWith("/api/file-import/preview"))
        await form.getByLabel("选择文件").setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from("id,name\n1,示例\n") })
        await preview
        await form.getByText("id", { exact: true }).first().waitFor()
    }
    await chooseCsv("orders.csv")
    assert.equal(await nameInput.inputValue(), "orders")
    await chooseCsv("customers.csv")
    assert.equal(await nameInput.inputValue(), "customers")
    await nameInput.fill("手动来源")
    await chooseCsv("sales.csv")
    await closeDrawer()
    await button("查看结构").click()
    await button("返回数据源").click()
    await button("添加数据源").click()
    assert.equal(await nameInput.inputValue(), "手动来源")
    assert.ok(await form.getByLabel("导入 sales.csv").isChecked())
    assert.ok(await form.getByRole("table", { name: "sales 数据预览" }).isVisible())
    await closeDrawer()
    await button("模型服务").click()
    await dialog.getByRole("button", { name: "继续编辑" }).click()
    await button("添加数据源").click()
    assert.equal(await nameInput.inputValue(), "手动来源")
    await form.getByRole("button", { name: "取消" }).click()
    await openSettings()
    await button("数据源").click()
    await button("添加数据源").click()
    await form.getByLabel("服务器上的数据库文件路径").fill(secondFile)
    await closeDrawer()
    await button("模型服务").click()
    await dialog.getByRole("button", { name: "放弃并离开" }).click()
    await page.getByRole("heading", { name: "AI 设置" }).waitFor()

    await grantFixture(page, origin, matching[0].id)
    const queries = [sourceA.id, matching[0].id].map((datasourceId, index) => ({
        id: "q" + index,
        datasourceId,
        table: "records",
        fields: ["name", "status"],
        filters: [],
        limit: 1,
        operation: { id: "data.query", version: 2 },
        sql: "SELECT name, status FROM records ORDER BY name ASC",
    }))
    const document = {
        version: 3, title: "独立表回归", description: "", queries,
        components: queries.map((query, i) => ({ id: "t" + i, type: "table", queryId: query.id, title: "业务表 " + i })),
    }
    const control = { id: "status", label: "状态条件", field: "status", operator: "eq", valueType: "text" }
    document.components[1].controls = [control]
    const response = await page.request.post(origin + "/api/workspaces", { headers, data: document })
    assert.equal(response.status(), 201, await response.text())
    const { id, revision } = await response.json()
    await page.goto(origin + "/community?workspace=" + id)
    const table = (index) => page.locator("section").filter({ has: page.getByRole("heading", { name: "业务表 " + index, exact: true }) })
    await table(1).getByRole("cell", { name: "B-Alpha" }).waitFor()
    await page.reload()
    await table(1).getByRole("cell", { name: "B-Alpha" }).waitFor()
    await table(1).getByRole("button", { name: "下一页" }).click()
    await table(1).getByRole("cell", { name: "B-Beta" }).waitFor()

    const workspaceUrl = origin + "/api/workspaces/" + id
    const instruction = page.getByLabel("描述工作台需求")
    let currentRevision = revision
    let changed = document
    const secondTableReads = []
    page.on("request", (request) => {
        if (request.headers()["x-shuriva-page-info"] === "total") return
        if (request.method() === "POST" && /\/api\/workspaces\/.*(query|preview)$/.test(request.url()) && request.postDataJSON().componentId === "t1") {
            secondTableReads.push(request)
        }
    })
    await page.route("**/api/assistant/turns", (route) => route.fulfill({ json: draftReply(route, changed) }))
    await button("展开 AI").click()
    async function editAndSave(text) {
        const originalCell = await table(1).getByRole("cell", { name: "B-Beta" }).elementHandle()
        const unchangedRows = await originalCell.evaluateHandle((cell) => {
            const state = { writes: 0, observer: new MutationObserver((mutations) => { state.writes += mutations.length }) }
            state.observer.observe(cell.closest("tbody"), { subtree: true, childList: true, characterData: true })
            return state
        })
        const hold = Promise.withResolvers()
        await page.route(workspaceUrl, async (route) => {
            await hold.promise
            await route.continue()
        }, { times: 1 })
        async function verifyPendingDraft() {
            try {
                await instruction.fill(text)
                await button("发送").click()
                await page.getByRole("status").filter({ hasText: "保存中…" }).waitFor()
                assert.equal(secondTableReads.length, 0)
                assert.equal(await originalCell.evaluate((cell) => cell.isConnected), true, "B must retain its rendered row")
                assert.equal(await unchangedRows.evaluate((state) => state.writes), 0, "Editing A must not rewrite B's row contents")
            } finally {
                hold.resolve()
                await unchangedRows.evaluate((state) => state.observer.disconnect())
                await unchangedRows.dispose()
                await originalCell.dispose()
            }
        }
        // The committed revision must revalidate B once, retaining its page and applied filters.
        const [saved, refreshed] = await Promise.all([
            page.waitForResponse((r) => r.url() === workspaceUrl && r.request().method() === "PUT").then(async response => {
                assert.equal(response.status(), 200, await response.text())
                return response
            }),
            // The previous revision's asynchronous total may arrive after editing starts.
            page.waitForResponse((r) => r.url() === workspaceUrl + "/query"
                && r.request().headers()["x-shuriva-page-info"] !== "total"
                && r.request().postDataJSON().componentId === "t1"),
            verifyPendingDraft(),
        ])
        assert.equal(saved.request().postDataJSON().revision, currentRevision)
        const workspace = await saved.json()
        assert.equal(workspace.id, id)
        assert.equal(workspace.revision, currentRevision + 1)
        currentRevision = workspace.revision
        await page.getByText("已自动保存", { exact: true }).waitFor()
        assert.equal(refreshed.status(), 200)
        const { revision: readRevision, params } = refreshed.request().postDataJSON()
        assert.equal(readRevision, currentRevision)
        assert.equal(params.offset, 1)
        assert.deepEqual(params.controls ?? {}, {})
        await table(1).getByRole("cell", { name: "B-Beta" }).waitFor()
        assert.equal(secondTableReads.length, 1)
        assert.equal(secondTableReads.pop().url(), workspaceUrl + "/query")
        assert.equal(await instruction.inputValue(), "")
        return workspace.document
    }
    for (const [limit, lastName] of [[2, "Beta"], [3, "Gamma"]]) {
        changed = { ...document, queries: [{ ...queries[0], limit }, queries[1]] }
        const updated = await editAndSave("只调整第一张表")
        assert.equal(updated.queries[0].limit, limit)
        await table(0).getByRole("cell", { name: lastName, exact: true }).waitFor()
        assert.equal(await table(1).getByRole("cell").filter({ hasNot: page.getByRole("checkbox") }).first().innerText(), "B-Beta")
    }
    await table(1).getByLabel("状态条件").fill("未提交")
    changed = structuredClone(changed)
    changed.components[1].controls[0].label = "订单状态"
    await editAndSave("把状态条件改名为订单状态")
    await table(1).getByLabel("订单状态").waitFor()
    assert.equal(await table(1).getByLabel("订单状态").inputValue(), "未提交")
    await table(0).getByRole("cell", { name: "Gamma", exact: true }).waitFor()
    await table(0).getByText("共 3 条", { exact: true }).waitFor()
    assert.equal(await table(0).getByRole("button", { name: "下一页" }).count(), 0)
    // A filter change and an additional unlinked detail are ordinary edits.
    const sql = "SELECT name, status FROM records WHERE name = :selected ORDER BY name ASC"
    changed = { ...changed, queries: [{ ...changed.queries[0], sql, parameters: { selected: "Beta" } }, queries[1]] }
    const previews = []
    const reads = []
    page.on("request", (request) => {
        if (request.headers()["x-shuriva-page-info"] === "total") return
        if (request.url().endsWith("/api/workspaces/preview")) previews.push(request.postDataJSON())
        if (request.url() === workspaceUrl + "/query") reads.push(request.postDataJSON())
    })
    function verifyCommittedReads(expectedIds) {
        assert.equal(previews.length, 0, "An automatic save must not race a preview against the previous revision")
        assert.deepEqual(reads.map((read) => read.componentId).sort(), expectedIds)
        assert.ok(reads.every((read) => read.revision === currentRevision))
        reads.length = 0
    }
    const filtered = await editAndSave("只看 Beta")
    assert.equal(filtered.queries[0].sql, sql)
    assert.deepEqual(filtered.queries[0].parameters, { selected: "Beta" })
    await table(0).getByRole("cell", { name: "Alpha", exact: true }).waitFor({ state: "hidden" })
    await table(0).getByRole("cell", { name: "Beta", exact: true }).waitFor()
    verifyCommittedReads(["t0", "t1"])
    const additional = { id: "more", type: "detail", queryId: "q0", title: "第二份详情" }
    changed = { ...changed, components: [...changed.components, additional] }
    const detailed = await editAndSave("增加详情")
    assert.deepEqual(detailed.components.find((item) => item.id === additional.id), additional)
    await page.getByRole("heading", { name: additional.title }).waitFor()
    verifyCommittedReads(["more", "t0", "t1"])
    assert.equal(secondTableReads.length, 0)

    // If the automatic save fails, both changed bindings need the last committed baseline.
    changed = structuredClone(changed)
    changed.queries[0].parameters.selected = "Gamma"
    await page.route(workspaceUrl, (route) => route.fulfill({ status: 503, json: { message: "保存失败" } }), { times: 1 })
    await instruction.fill("只看 Gamma")
    await button("发送").click()
    await page.getByText("未保存草稿", { exact: true }).waitFor()
    await table(0).getByRole("cell", { name: "Gamma", exact: true }).waitFor()
    const detailValue = page.locator("dd").filter({ hasText: /^Gamma$/ })
    await detailValue.waitFor()
    assert.deepEqual(previews.map((read) => read.componentId).sort(), ["more", "t0"])
    for (const preview of previews) assert.deepEqual(preview.baseline, { id, revision: currentRevision })
    assert.equal(secondTableReads.length, 0)
    await button("放弃修改").click()
    await table(0).getByRole("cell", { name: "Beta", exact: true }).waitFor()
    await detailValue.waitFor({ state: "detached" })
    assert.equal(await button("保存修改").count(), 0)
    await setAutoRefresh(page, table(0), 30)
    await page.context().clearCookies()
    await page.clock.fastForward(31_000)
    await page.getByLabel("管理员账号").waitFor()
    assert.equal(await page.getByRole("heading", { name: document.title }).count(), 0)
    return { retry: true, restored: true, unrelatedRequests: secondTableReads.length, expired: true }
}
