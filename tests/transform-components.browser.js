import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

const by = (scope, role, name) => scope.getByRole(role, { name, exact: true })
const button = (scope, name) => by(scope, "button", name)
const region = (scope, title) => by(scope, "region", title)
const text = (scope, value) => scope.getByText(value, { exact: true })
const headers = { "x-shuriva-request": "1", "x-shuriva-transforms": "5" }
const tableSource = 'const 隐藏 = v => "=safe-" + v.length; // 保留原文'
const namedFields = ["状态 标签", "id", "name", "index", "a", "b", "c", "d", "e", "f"]

function captureCopies() {
    window.copies = []
    Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { async writeText(value) { window.copies.push(value) } },
    })
}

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

// Only the fixture's disposable SQLite database is used. Script edits and guest execution go through the UI.
async function setup(page, origin) {
    const post = (path, data) => page.request.post(origin + "/api/" + path, { data, headers: { ...headers, origin } })
    assert.ok((await post("auth/login", { username: "admin", password: "shuriva" })).ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const response = await post("workspaces", {
        title: "组件脚本验收", version: 2, queries: [{
            id: "q",
            datasourceId: source.id,
            table: "records",
            fields: ["id", "name", "status"],
            operation: { id: "data.query", version: 2 },
            sql: "SELECT id, name, status FROM records ORDER BY id ASC",
            identity: "id",
        }, {
            id: "named", datasourceId: source.id, table: "named_rows", fields: namedFields,
            operation: { id: "data.query", version: 2 }, identity: "id",
            sql: 'SELECT ' + namedFields.map(name => '"' + name + '"').join(", ") + ' FROM named_rows ORDER BY id',
        }],
        components: [
            { id: "list", type: "table", queryId: "q", title: "处理列表" },
            { id: "other", type: "table", queryId: "q", title: "原始列表" },
            { id: "bars", type: "chart", queryId: "q", title: "编号图", chartType: "bar", xField: "name", yField: "id" },
            { id: "first", type: "metric", queryId: "q", title: "首项编号", field: "id" },
            { id: "detail", type: "detail", queryId: "q", title: "首项详情" },
            { id: "drawer", type: "detail", queryId: "q", title: "行详情", rowFrom: { componentId: "list", keyField: "id" } },
            { id: "named-list", type: "table", queryId: "named", title: "按字段名读取" },
            { id: "protected-list", type: "table", queryId: "named", title: "排除受保护列", columns: [
                { field: "a", hidden: true },
                { field: "name", displayPlan: { version: 1, rules: [{
                    id: randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: "Alpha" },
                    then: { op: "literal", value: "已隐藏" },
                }] } },
            ] },
        ],
    })
    assert.equal(response.status(), 201, await response.text())
    return response.json()
}

function editor(page, endpoint, initial) {
    const dialog = by(page, "dialog", "显示脚本")
    const code = dialog.getByLabel("脚本源码", { exact: true })
    const activate = button(dialog, "启用并应用")
    const trial = button(dialog, "试运行")
    let current = initial
    async function open(title, field) {
        await button(page, "显示脚本 · " + title).click()
        await dialog.waitFor()
        const target = dialog.getByLabel("目标字段", { exact: true })
        if (await target.inputValue() !== field) await target.selectOption(field)
    }
    async function loaded(expected) {
        await code.waitFor()
        await page.waitForFunction(([node, value]) => node.value === value && !node.disabled, [await code.elementHandle(), expected])
        assert.equal(await button(dialog, "查看源码").count(), 0)
    }
    async function cancel() {
        await button(dialog, "取消").click()
        await dialog.waitFor({ state: "hidden" })
    }
    async function preview(source, scope = "value") {
        const selected = dialog.getByLabel("处理范围", { exact: true })
        if (await selected.inputValue() !== scope) await selected.selectOption(scope)
        assert.equal(await dialog.getByRole("checkbox").count(), 0)
        assert.doesNotMatch(await dialog.innerText(), /已包含目标字段|已选\s*\d+\s*个/)
        await code.fill(source)
        assert.equal(await activate.count(), 0, "source changes require a new trial")
        const [request] = await Promise.all([
            page.waitForRequest((item) => item.url().endsWith("/api/workspaces/transforms/trial")),
            trial.click(),
        ])
        assert.equal(Object.hasOwn(request.postDataJSON().spec, "inputs"), false)
        await dialog.getByRole("status").filter({ hasText: "试运行成功" }).waitFor()
        assert.ok(await activate.isEnabled())
    }
    async function write(control, method = "PUT", addedRevisions = 1) {
        await control.waitFor()
        const [response] = await Promise.all([
            page.waitForResponse((item) => item.request().method() === method && item.url() === endpoint),
            control.click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        const saved = await response.json()
        assert.equal(saved.revision, current.revision + addedRevisions)
        assert.deepEqual(saved.document.queries, initial.document.queries)
        const sibling = initial.document.components.find((item) => item.id === "other")
        if (sibling) assert.deepEqual(saved.document.components.find((item) => item.id === "other"), sibling)
        for (const component of saved.document.components) {
            for (const binding of component.transforms ?? []) assert.equal(Object.hasOwn(binding, "inputs"), false)
        }
        assert.doesNotMatch(JSON.stringify(saved), /function transform|=safe-/)
        current = saved
        await dialog.waitFor({ state: "hidden" })
        return saved
    }
    async function unchanged() {
        const stored = await page.request.get(endpoint, { headers })
        assert.equal(stored.status(), 200)
        const saved = await stored.json()
        assert.equal(saved.revision, current.revision)
        assert.deepEqual(saved.document, current.document)
    }
    async function apply(title, field, source, scope) {
        await open(title, field)
        await preview(source, scope)
        return write(activate)
    }
    return { loaded, dialog, code, trial, activate, open, cancel, preview, write, unchanged, apply }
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
    const scope = edit.dialog.getByLabel("处理范围", { exact: true })
    assert.equal(await scope.inputValue(), "value")
    for (const [mode, parameter] of [["row", "row"], ["page", "rows"], ["value", "input"]]) {
        await scope.selectOption(mode)
        const example = await edit.code.getAttribute("placeholder")
        assert.ok(example.startsWith("function(" + parameter + ") {"))
        assert.doesNotMatch(example, /=>/)
        if (mode !== "value") {
            assert.match(example, /row\.name/)
            assert.doesNotMatch(example, /row\.(?:v\d+|index)\b/)
        }
        assert.equal(await edit.code.inputValue(), "")
    }
    const editorHeight = (await edit.code.boundingBox()).height
    await edit.code.fill("function transform(input) {\n" + "\n".repeat(140) + "return input\n}")
    assert.equal((await edit.code.boundingBox()).height, editorHeight, "long code must scroll inside the editor")
    assert.ok(await edit.trial.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
    await edit.code.fill("function transform(")
    await button(edit.dialog, "检查语法").click()
    await edit.dialog.getByRole("alert").filter({ hasText: "语法" }).waitFor()
    assert.equal(await edit.activate.count(), 0)
    for (const [source, message] of [
        ["async v => v", "只支持同步函数"],
        ["function a(x) {return x} function b(x) {return x}", "多个函数"],
        ["const a = 1", "未找到可调用的函数"],
    ]) {
        await edit.code.fill(source)
        await button(edit.dialog, "检查语法").click()
        await edit.dialog.getByRole("alert").filter({ hasText: message }).waitFor()
        assert.equal(await edit.activate.count(), 0)
    }
    // Exercise client expiry with a real trial token, shortening only the advertised preview lifetime.
    await page.route(origin + "/api/workspaces/transforms/trial", async (route) => {
        const response = await route.fetch()
        const grant = await response.json()
        await route.fulfill({ response, json: { ...grant, ttlMs: 3000, expiresAt: Date.now() + 3000 } })
    }, { times: 1 })
    await edit.preview(tableSource)
    await edit.dialog.getByRole("alert").filter({ hasText: "预览授权已过期" }).waitFor()
    assert.equal(await edit.activate.count(), 0, "expired trial allowed saving")
    await edit.unchanged()
    await edit.preview(tableSource)
    assert.equal(await edit.dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), true, "mobile overflow")
    await page.waitForFunction(() => {
        const dialog = document.querySelector('[data-slot="dialog-content"]')
        const result = dialog?.querySelector("ol li")?.getBoundingClientRect()
        return result && result.top > 0 && result.bottom < innerHeight &&
            dialog.querySelector("li").contains(document.elementFromPoint(result.x + 4, result.y + 4))
    })
    assert.ok(await edit.activate.evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
    await text(edit.dialog, "=safe-4").waitFor()
    await edit.code.fill(tableSource + " ")
    assert.equal(await edit.activate.count(), 0, "stale preview enabled")
    await edit.preview(tableSource)
    await edit.cancel()
    await page.waitForFunction((el) => document.activeElement === el, await button(page, "显示脚本 · 处理列表").elementHandle())
    await page.setViewportSize({ width: 1366, height: 700 })
    await edit.unchanged()
    await raw.waitFor()
    await edit.open("处理列表", "name")
    await edit.preview(tableSource)
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "PUT") return route.continue()
        await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
        await route.fulfill({ status: 422, json: { error: "本次保存被拒绝" } })
    }, { times: 1 })
    await edit.activate.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "本次保存被拒绝" }).waitFor()
    assert.equal(await edit.code.inputValue(), "")
    await edit.cancel()
    await edit.unchanged()
    const installed = await edit.apply("处理列表", "name", tableSource)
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
    assert.ok(await edit.code.isDisabled() && await edit.trial.isDisabled())
    await button(edit.dialog, "重新加载").click()
    await edit.loaded(tableSource)
    const fields = edit.dialog.getByLabel("目标字段", { exact: true })
    await fields.selectOption("status")
    assert.equal(await edit.code.inputValue(), "")
    await fields.selectOption("name")
    await edit.loaded(tableSource)
    await edit.unchanged()
    await edit.dialog.getByLabel("处理范围").selectOption("row")
    await edit.dialog.getByText(/原配置.*单个值.*name/).waitFor()
    await edit.dialog.getByText(/新配置.*同一行.*全部已授权字段.*文本/).waitFor()
    assert.doesNotMatch(await edit.dialog.innerText(), /name、status/)
    await edit.code.fill('function transform(row) { return row.name + " " + row.status }')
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
    await edit.code.fill("function transform() { throw Error('private-error') }")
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
    await edit.preview(tableSource)
    await edit.write(edit.activate, "PUT", 0)
    await by(table, "cell", "=safe-4").waitFor()
}

async function checkBarValues(chart) {
    const bars = chart.locator(".recharts-bar-rectangle path")
    await bars.nth(2).waitFor()
    assert.equal(await bars.count(), 3)
    assert.equal(await chart.locator("details, table").count(), 0)
    const tip = chart.locator("[data-chart]").getByRole("status")
    for (const [index, name] of ["Alpha", "Beta", "Gamma"].entries()) {
        await bars.nth(index).hover()
        await text(tip, name).waitFor()
        await text(tip, "id · " + (index + 1) * 10).waitFor()
    }
}

async function otherComponents(page, edit, endpoint) {
    const chart = region(page, "编号图")
    const metric = region(page, "首项编号")
    const detail = region(page, "首项详情")
    await edit.open("编号图", "id")
    const example = "function(input){\n  return input+1\n}"
    await edit.code.fill(example)
    await button(edit.dialog, "检查语法").click()
    await edit.dialog.getByRole("status").filter({ hasText: "语法检查通过" }).waitFor()
    await edit.preview(example)
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["2", "3", "4"])
    await edit.code.fill("v => String(v)")
    await edit.trial.click()
    await edit.dialog.getByRole("alert").filter({ hasText: "有限数值" }).waitFor()
    await edit.cancel()
    await edit.unchanged()
    await edit.apply("编号图", "id", `function 扩大(rows) {
        return rows.map((row, index) => {
            if (Object.keys(row).sort().join() !== "id,name,status") throw Error()
            return { index, value: row.id * 10 }
        })
    }`, "page")
    await checkBarValues(chart)
    await edit.open("首项编号", "id")
    assert.deepEqual(await edit.dialog.getByLabel("目标字段").locator("option").allTextContents(), ["id"])
    await edit.preview('row => "序号-" + row.id + "-" + row.name + "-" + row.status', "row")
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["序号-1-Alpha-new"])
    // The server commits this revision, but the browser loses the response. It must reread, never repeat a PUT.
    let updates = 0
    const observe = (request) => { if (request.method() === "PUT" && request.url() === endpoint) updates++ }
    page.on("request", observe)
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "PUT") return route.continue()
        const response = await route.fetch()
        assert.equal(response.status(), 200)
        await route.abort("failed")
    }, { times: 1 })
    await edit.write(edit.activate, "GET")
    page.off("request", observe)
    assert.equal(updates, 1)
    await text(metric, "序号-1-Alpha-new").waitFor()
    await edit.open("首项详情", "name")
    await edit.preview('r => "详情-" + r.name.length + "-" + (r.status ?? "受保护")', "row")
    await edit.write(edit.activate)
    await text(detail, "详情-5-new").waitFor()
    await edit.open("首项详情", "name")
    const target = edit.dialog.getByLabel("目标字段", { exact: true })
    // A sibling can now get its own script. Neither script sees the other's input.
    for (const field of ["status", "id"]) {
        const dependency = target.locator('option[value="' + field + '"]')
        assert.equal(await dependency.evaluate((option) => option.matches(":disabled")), false)
        assert.equal(await dependency.innerText(), field)
    }
    await target.press("ArrowDown")
    assert.equal(await target.inputValue(), "status")
    await edit.preview('r => "name" in r ? "错误" : "状态-" + r.id + "-" + r.status', "row")
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), ["状态-1-new"])
    await edit.write(edit.activate)
    await text(detail, "详情-5-受保护").waitFor()
    await text(detail, "状态-1-new").waitFor()
    const table = region(page, "处理列表")
    const drawer = by(page, "dialog", "行详情")
    await button(table, "查看详情：1").click()
    await text(drawer, "Alpha").waitFor()
    await edit.apply("行详情", "name", 'function transform(v) { return "抽屉-" + v.length }')
    // The table may close its drawer while reloading the saved revision, after the script dialog exits.
    const transformed = text(drawer, "抽屉-5")
    const reopen = button(table, "查看详情：1")
    await transformed.or(reopen).first().waitFor()
    if (!await transformed.isVisible()) await reopen.click()
    await transformed.waitFor()
    await button(drawer, "下一条").click()
    await text(drawer, "抽屉-4").waitFor()
    assert.doesNotMatch(await drawer.innerText(), /Alpha|Beta|抽屉-5/)
    await button(drawer, "关闭详情").click()
    await page.reload()
    await by(table, "cell", "=safe-4").waitFor()
    await by(region(page, "原始列表"), "cell", "Beta").waitFor()
    await text(metric, "序号-1-Alpha-new").waitFor()
    await text(detail, "详情-5-受保护").waitFor()
    await text(detail, "状态-1-new").waitFor()
    await checkBarValues(chart)
    await button(table, "查看详情：2").click()
    await text(drawer, "抽屉-4").waitFor()
    await button(drawer, "关闭详情").click()
    await edit.unchanged()
}

async function namedInputs(page, edit) {
    const [target] = namedFields
    const scope = edit.dialog.getByLabel("处理范围")
    const rows = edit.dialog.locator("ol li")
    await edit.open("按字段名读取", target)
    await scope.selectOption("row")
    assert.match(await edit.code.getAttribute("placeholder"), /row\["状态 标签"\]/)
    const source = `function(row) {
        if (Object.keys(row).length !== 10 || "v1" in row) throw Error()
        return [row.id, row.name, row["状态 标签"], row.index, row.a + row.b + row.c + row.d + row.e + row.f].join("-")
    }`
    const expected = ["1-Alpha-new-101-21", "2-Beta-done-102-21", "3-Gamma-new-103-21"]
    await edit.preview(source, "row")
    assert.deepEqual(await rows.allTextContents(), expected)
    await scope.selectOption("page")
    assert.equal(await edit.activate.count(), 0, "changing scope must invalidate the trial")
    await edit.preview('rows => rows.map((row, index) => ({index, value: row["状态 标签"] + "-" + Object.keys(row).length}))', "page")
    assert.deepEqual(await rows.allTextContents(), ["new-10", "done-10", "new-10"])
    await edit.preview('value => typeof value + "-" + value', "value")
    assert.deepEqual(await rows.allTextContents(), ["string-new", "string-done", "string-new"])
    await edit.preview(source, "row")
    assert.deepEqual(await rows.allTextContents(), expected, "switching back must restore all fields")
    await edit.write(edit.activate)
    await page.reload()
    await by(region(page, "按字段名读取"), "cell", expected[0]).waitFor()
    await edit.open("按字段名读取", target)
    await edit.loaded(source)
    assert.equal(await scope.inputValue(), "row")
    assert.equal(await edit.dialog.getByRole("checkbox").count(), 0)
    await scope.selectOption("page")
    await edit.code.fill('rows => rows.map((row, index) => ({index, value: row["状态 标签"] + "-" + row.index + "-" + index}))')
    await edit.trial.click()
    await button(edit.dialog, "确认替换并启用").waitFor()
    assert.deepEqual(await rows.allTextContents(), ["new-101-0", "done-102-1", "new-103-2"])
    await edit.cancel()
    await edit.unchanged()
}

function watchEdits(page) {
    const events = []
    const observe = (request) => {
        if (request.method() === "PUT") events.push("write")
        if (request.url().endsWith("/api/workspaces/transforms/trial")) events.push("trial")
        if (request.url().endsWith("/api/workspaces/transforms/run") && request.postDataJSON().confirmed) events.push("confirm")
    }
    page.on("request", observe)
    return (expected) => {
        page.off("request", observe)
        assert.deepEqual(events, expected)
    }
}

async function protectedInputs(page, edit) {
    const title = "排除受保护列"
    const table = region(page, title)
    await edit.apply(title, "b", 'value => "标记-" + value')
    await by(table, "cell", "标记-2").first().waitFor()
    await by(table, "cell", "已隐藏").waitFor()
    await edit.open(title, "状态 标签")
    assert.equal(await edit.dialog.getByLabel("目标字段").locator('option[value="a"]').count(), 0)
    // The component shares its query with the ten-field table above. Its hidden,
    // scripted and display-plan fields must be absent even on rows matching no rule.
    const keys = "c,d,e,f,id,index,状态 标签"
    const source = 'rows => rows.map((row, index) => ({index, value: Object.keys(row).sort().join()}))'
    await edit.preview('row => Object.keys(row).sort().join()', "row")
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [keys, keys, keys])
    await edit.preview(source, "page")
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [keys, keys, keys])
    await edit.write(edit.activate)
    await page.reload()
    await by(table, "cell", keys).nth(2).waitFor()
    await by(table, "cell", "标记-2").first().waitFor()
    await edit.unchanged()

    // Once the sibling's script is removed, b is readable on the very next run.
    await edit.open(title, "b")
    await button(edit.dialog, "移除脚本").click()
    const checkEdits = watchEdits(page)
    await edit.write(button(edit.dialog, "确认移除"))
    const expanded = "b," + keys
    await by(table, "cell", expanded).nth(2).waitFor()
    await page.reload()
    await by(table, "cell", expanded).nth(2).waitFor()
    assert.equal(await by(table, "cell", "标记-2").count(), 0)
    checkEdits(["write"])
    await edit.open(title, "状态 标签")
    await edit.loaded(source)
    assert.equal(await edit.dialog.getByLabel("处理范围").inputValue(), "page")
    await edit.trial.click()
    await edit.activate.waitFor()
    assert.doesNotMatch(await edit.dialog.innerText(), /新增读取|不再读取|确认替换并启用/)
    assert.deepEqual(await edit.dialog.locator("ol li").allTextContents(), [expanded, expanded, expanded])
    await edit.cancel()
    await by(table, "cell", expanded).nth(2).waitFor()
    await edit.unchanged()
}

async function independentTrial(page, origin, datasourceId) {
    const base = { datasourceId, table: "records", operation: { id: "data.query", version: 2 } }
    const created = await page.request.post(origin + "/api/workspaces", {
        headers: { ...headers, origin }, data: {
            title: "独立显示", version: 2,
            queries: [
                { ...base, id: "rows", fields: ["id", "status", "name"], identity: "id", sql: "SELECT id, status, name FROM records" },
                { ...base, id: "counts", fields: ["status", "n"], sql: "SELECT status, COUNT(id) AS n FROM records GROUP BY status ORDER BY n DESC",
                    annotations: { dimensions: ["status"], measures: [{ fn: "count", field: "id", as: "n" }] } },
            ],
            components: [
                { id: "source", type: "chart", chartType: "bar", queryId: "counts", xField: "status", yField: "n",
                    title: "状态统计" },
                { id: "target", type: "table", queryId: "rows", title: "独立列表" },
                { id: "selected", type: "detail", queryId: "rows", title: "资料", rowFrom: { componentId: "target", keyField: "id" } },
            ],
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const initial = await created.json()
    const edit = editor(page, origin + "/api/workspaces/" + initial.id, initial)
    await page.goto(origin + "/community?workspace=" + initial.id)
    await page.locator(".recharts-bar-rectangle path").first().click()
    const table = region(page, "独立列表")
    await by(table, "cell", "Gamma").waitFor()
    await by(table, "cell", "Beta").waitFor()
    await edit.open("独立列表", "name")
    const fields = edit.dialog.getByLabel("目标字段", { exact: true })
    assert.deepEqual(await fields.evaluate(el => Array.from(el.options, opt => opt.value)), ["id", "status", "name"])
    await edit.preview('row => row.status + "-" + row.name', "row")
    await edit.write(edit.activate)
    await by(table, "cell", "new-Alpha").waitFor()
    await by(table, "cell", "done-Beta").waitFor()
    await edit.unchanged()
}

async function dynamicQuery(page, origin, datasourceId) {
    // Only an exact direct projection can change sibling fields while retaining
    // the target's authorization. Adding an ORDER BY creates a new SQL binding.
    const projection = fields => "SELECT " + fields.map(name => '"' + name + '"').join(", ") + ' FROM "named_rows"'
    const initialFields = ["id", "name", "index"]
    const query = {
        id: "changing",
        datasourceId,
        table: "named_rows",
        fields: initialFields,
        operation: { id: "data.query", version: 2 },
        sql: projection(initialFields),
        identity: "id",
    }
    const titles = ["动态同一行", "动态当前结果"]
    const created = await page.request.post(origin + "/api/workspaces", {
        headers: { ...headers, origin }, data: {
            title: "动态查询列", version: 2, queries: [query],
            components: titles.map((title, i) => ({ id: "table" + i, type: "table", queryId: query.id, title })),
        },
    })
    assert.equal(created.status(), 201, await created.text())
    const initial = await created.json()
    const endpoint = origin + "/api/workspaces/" + initial.id
    const edit = editor(page, endpoint, initial)
    await page.goto(origin + "/community?workspace=" + initial.id)
    await edit.apply(titles[0], "name", 'row => Object.values(row).join("-")', "row")
    let current = await edit.apply(titles[1], "name", 'rows => rows.map((row, index) => ({index, value: Object.values(row).join("-")}))', "page")
    const checkEdits = watchEdits(page)
    const verify = async (expected) => {
        for (const title of titles) await by(region(page, title), "cell", expected).waitFor()
        assert.equal(await edit.dialog.count(), 0)
    }
    // Target first, then the other fields in the current projection's order.
    await verify("Alpha-1-101")
    const updatedFields = [...initialFields, "状态 标签"]
    for (const [sql, code] of [
        [query.sql, "workspace_invalid_params"],
        [projection(updatedFields) + " ORDER BY id ASC", "workspace_transform_binding"],
    ]) {
        const { revision, document } = current
        const denied = await page.request.put(endpoint, {
            headers: { ...headers, origin },
            data: { revision, document: { ...document, queries: [{ ...document.queries[0], fields: updatedFields, sql }] } },
        })
        assert.equal(denied.status(), 400, await denied.text())
        assert.equal((await denied.json()).code, code)
        const stored = await (await page.request.get(endpoint, { headers })).json()
        assert.equal(stored.revision, revision)
        assert.deepEqual(stored.document, document)
    }
    for (const [fields, expected] of [
        [["id", "name", "index", "状态 标签"], "Alpha-1-101-new"],
        [["状态 标签", "index", "id", "name"], "Alpha-new-101-1"],
        [["状态 标签", "id", "name"], "Alpha-new-1"],
    ]) {
        const { document, revision } = current
        const sql = projection(fields)
        const response = await page.request.put(endpoint, {
            headers: { ...headers, origin },
            data: { revision, document: { ...document, queries: [{ ...document.queries[0], sql, fields }] } },
        })
        assert.equal(response.status(), 200, await response.text())
        current = await response.json()
        assert.equal(current.revision, revision + 1)
        assert.deepEqual(current.document.components, document.components)
        assert.equal(current.document.queries[0].sql, sql)
        assert.deepEqual(current.document.queries[0].fields, fields)
        const grants = titles.map((_, i) => page.waitForResponse((item) =>
            item.url().endsWith("/api/workspaces/transforms/run") && item.request().postDataJSON().componentId === "table" + i))
        const [responses] = await Promise.all([Promise.all(grants), page.reload()])
        await verify(expected)
        for (const grant of responses) {
            assert.equal(grant.status(), 200)
            assert.deepEqual((await grant.json()).fields, ["name", ...fields.filter((field) => field !== "name")])
        }
        const stored = await page.request.get(endpoint, { headers })
        assert.equal((await stored.json()).revision, current.revision)
    }
    // The API client issued only the three query edits. Page-level requests track
    // any unintended browser writes, retrials or confirmations during reload.
    checkEdits([])
}

export default async function transformComponents(page, origin) {
    page.setDefaultTimeout(10_000)
    await page.setViewportSize({ width: 1366, height: 700 })
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.addInitScript(captureCopies)
    const initial = await setup(page, origin)
    const endpoint = origin + "/api/workspaces/" + initial.id
    const edit = editor(page, endpoint, initial)
    await page.goto(origin + "/community?workspace=" + initial.id)
    const revision = await tableFlow(page, edit, origin, endpoint)
    console.log("Trial, cancel, copy, search, failure, reload, pause and remove passed")
    await historyFlow(page, edit, revision)
    console.log("Version preview, restore, undo, redo and reactivation passed")
    await otherComponents(page, edit, endpoint)
    console.log("Chart, metric, lost response, detail and drawer passed")
    await namedInputs(page, edit)
    console.log("Ten automatic inputs, scope switching, save, reload and page indices passed")
    await protectedInputs(page, edit)
    console.log("Protected inputs and automatic restoration after removing a sibling script passed")
    await independentTrial(page, origin, initial.document.queries[0].datasourceId)
    console.log("Independent table script trial and unchanged chart scope passed")
    await dynamicQuery(page, origin, initial.document.queries[0].datasourceId)
    console.log("Adding, reordering and removing query fields without retrial passed for both saved scripts")
    const info = await (await page.request.get(origin + "/test-info")).json()
    assert.equal(info.generationRequests, 0)
    assert.equal(info.unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
