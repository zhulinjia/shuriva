import { grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

function display(op, expected, value) {
    return { version: 1, rules: [{
        id: randomUUID(), when: { op, input: { op: "cell" }, expected }, then: { op: "literal", value },
    }] }
}

// Import only into the disposable browser fixture. Both tables use the same authorized query.
async function createWorkspace(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = (path, data) => page.request.post(origin + "/api/" + path, { headers, data })
    const login = await post("auth/login", { username: "admin", password: "shuriva" })
    assert.ok(login.ok())
    const csv = [
        "record,email,photo,state",
        "R1,alice@example.test,https://static.example.test/private.png,vip",
        "R2,bob@sub.example.test,https://static.example.test/visible.png,normal",
    ].join("\r\n")
    const imported = await post("file-import", {
        name: "列显示验收", files: [{ name: "people.csv", content: Buffer.from(csv).toString("base64") }],
        tables: [{ fileIndex: 0, sheet: "people", table: "people", mode: "add" }],
    })
    assert.equal(imported.status(), 201, await imported.text())
    const { id } = await imported.json()
    await grantFixture(page, origin, id)
    const columns = [
        { field: "record", label: "编号" },
        { field: "email", label: "邮箱", format: "email",
            rules: [{ when: [{ operator: "contains", value: "example.test" }], color: "gray", icon: "alert" }] },
        { field: "photo", label: "图片", format: "image" },
        { field: "state", label: "级别", format: "badge", dictionary: [
            { value: "vip", label: "付费会员", color: "green" }, { value: "normal", label: "普通会员" },
        ] },
    ]
    const saved = await post("workspaces", {
        title: "列显示验收", version: 2,
        queries: [{ id: "q", datasourceId: id, table: "people", fields: columns.map(({ field }) => field),
            operation: { id: "data.query", version: 2 }, sql: "SELECT record, email, photo, state FROM people ORDER BY record" }],
        components: [
            { id: "edited", type: "table", title: "调整列表", queryId: "q", columns: [
                columns[0], columns[1],
                { ...columns[2], displayPlan: display("text.endsWith", "/private.png", "图片已省略") },
                { ...columns[3], displayPlan: display("text.eq", "vip", "仅内部") },
            ] },
            { id: "original", type: "table", title: "原始列表", queryId: "q", columns },
        ],
    })
    assert.equal(saved.status(), 201, await saved.text())
    return saved.json()
}

export default async function tableDisplay(page, origin) {
    page.setDefaultTimeout(10_000)
    const errors = []
    const writes = []
    const reads = []
    page.on("pageerror", (error) => errors.push(error.message))
    const scriptRequests = []
    page.on("request", (request) => {
        if (/\.wasm($|\?)|sandbox-worker|\/workspaces\/transforms\//.test(request.url())
            || request.headers()["x-shuriva-transform-read"]) scriptRequests.push(request.url())
        if (request.method() === "PUT" || request.url().endsWith("/api/assistant/turns")) writes.push(request.url())
        if (request.url().endsWith("/query") && request.headers()["x-shuriva-page-info"] === "1") reads.push(request.postDataJSON())
    })
    // Do not read or replace the OS clipboard.
    await page.addInitScript(() => {
        window.copies = []
        Object.defineProperty(navigator, "clipboard", {
            configurable: true, value: { async writeText(text) { window.copies.push(text) } },
        })
    })
    const start = await createWorkspace(page, origin)
    const endpoint = origin + "/api/workspaces/" + start.id
    await page.goto(origin + "/community?workspace=" + start.id)
    const by = (target, role, name) => target.getByRole(role, { name, exact: true })
    const button = (target, name) => by(target, "button", name)
    const row = (target, id) => target.getByRole("row").filter({ has: by(page, "cell", id) })
    const edited = by(page, "region", "调整列表")
    const original = by(page, "region", "原始列表")
    const hit = row(edited, "R1")
    const miss = row(edited, "R2")
    const sheet = by(page, "dialog", "列设置")
    const emailLink = (target) => by(target, "link", "alice@example.test")
    const email = (document) => document.components[0].columns.find((column) => column.field === "email")
    async function openRules() {
        await button(edited, "列设置").click()
        await button(sheet, "设置列 邮箱").click()
        await sheet.getByText("表头与格式", { exact: true }).click()
        await sheet.getByText("满足条件时显示", { exact: true }).click()
    }
    async function save(action = "应用显示规则") {
        const pending = page.waitForResponse((r) => r.request().method() === "PUT" && r.url() === endpoint)
        await button(sheet, action).click()
        const response = await pending
        assert.equal(response.status(), 200, await response.text())
        const saved = await response.json()
        assert.deepEqual(saved.document.queries, start.document.queries)
        assert.deepEqual(saved.document.components[1], start.document.components[1])
        assert.deepEqual(email(saved.document).rules, email(start.document).rules)
        if (await sheet.isVisible()) await button(sheet, "完成").click()
        await sheet.waitFor({ state: "hidden" })
        return saved
    }
    async function checkDisplay() {
        await by(hit, "cell", "-").waitFor()
        await edited.getByText(/邮箱本页已替换 1 条/).waitFor()
        await by(hit, "cell", "图片已省略").waitFor()
        await by(hit, "cell", "仅内部").waitFor()
        assert.doesNotMatch(await hit.evaluate((node) => node.outerHTML), /alice@|private\.png|付费会员|mailto:/)
        assert.equal(await hit.locator("a, img, [data-slot=badge], td > .bg-muted").count(), 0)
        assert.equal(await by(miss, "link", "bob@sub.example.test").getAttribute("href"), "mailto:bob@sub.example.test")
        assert.equal(await miss.locator('a[href$="/visible.png"]').count(), 1)
        await miss.getByText("普通会员", { exact: true }).waitFor()
        assert.equal(await miss.locator("td > .bg-muted").count(), 1)
        const sibling = row(original, "R1")
        assert.equal(await emailLink(sibling).getAttribute("href"), "mailto:alice@example.test")
        assert.equal(await sibling.locator('a[href$="/private.png"]').count(), 1)
        await sibling.getByText("付费会员", { exact: true }).waitFor()
    }

    await emailLink(hit).waitFor()
    await openRules()
    await sheet.getByLabel("显示条件", { exact: true }).selectOption({ label: "邮箱域名" })
    const expected = sheet.getByLabel("匹配内容", { exact: true })
    await expected.fill("@example.test")
    await sheet.getByLabel("显示结果", { exact: true }).fill("-")
    await button(sheet, "应用显示规则").click()
    await sheet.getByRole("alert").filter({ hasText: "请只填域名" }).waitFor()
    await expected.fill("different.test")
    await sheet.getByText(/当前页预计命中\s*0\s*条/).waitFor()
    assert.deepEqual(writes, [])
    await expected.fill("example.test")
    await sheet.getByText(/当前页预计命中\s*1\s*条/).waitFor()
    const added = await save()
    assert.equal(added.revision, start.revision + 1)
    const [rule] = email(added.document).displayPlan.rules
    await checkDisplay()
    await page.reload()
    await checkDisplay()

    const beforeCopy = reads.length
    await by(hit, "cell", "-").press("Control+c")
    await edited.getByText("已复制单元格").waitFor()
    await by(edited, "checkbox", "选择第 1 行").click()
    await by(edited, "checkbox", "选择第 2 行").click()
    await button(edited, "复制所选").click()
    await edited.getByText("已复制 2 行及表头").waitFor()
    assert.deepEqual(await page.evaluate(() => window.copies), [
        "'-", "编号\t邮箱\t图片\t级别\nR1\t'-\t图片已省略\t仅内部\nR2\tbob@sub.example.test\t查看图片 · static.example.test\t普通会员",
    ])
    assert.equal(reads.length, beforeCopy)

    const search = by(edited, "searchbox", "搜索表格")
    await edited.getByLabel("搜索范围").selectOption("email")
    await search.fill("alice@example.test")
    await search.press("Enter")
    await miss.waitFor({ state: "detached" })
    await by(hit, "cell", "-").waitFor()
    assert.deepEqual(reads.at(-1).params.table.search, { fields: ["email"], value: "alice@example.test" })
    await search.fill("bob@sub.example.test")
    await search.press("Enter")
    await edited.getByText(/邮箱本页未匹配/).waitFor()
    await by(miss, "link", "bob@sub.example.test").waitFor()
    await button(edited, "清空搜索").click()
    await checkDisplay()

    await openRules()
    await button(sheet, "修改第 1 条显示规则").click()
    await sheet.getByLabel("显示结果", { exact: true }).fill("已修改")
    const modified = await save()
    assert.equal(modified.revision, added.revision + 1)
    assert.equal(email(modified.document).displayPlan.rules[0].id, rule.id)
    await by(hit, "cell", "已修改").waitFor()

    await openRules()
    const removed = await save("删除第 1 条显示规则")
    assert.equal(removed.revision, modified.revision + 1)
    assert.equal(email(removed.document).displayPlan, undefined)
    await emailLink(hit).waitFor()
    assert.equal(await hit.locator("td > .bg-muted").count(), 1)
    await by(hit, "cell", "图片已省略").waitFor()

    await button(page, "版本历史").click()
    const history = by(page, "dialog", "版本历史")
    await button(history, "查看版本 " + added.revision).click()
    const preview = by(history, "region", "调整列表")
    const historical = row(preview, "R1")
    await by(historical, "cell", "-").waitFor()
    assert.equal(await by(historical, "cell", "已替换").count(), 2)
    assert.doesNotMatch(await historical.evaluate((node) => node.outerHTML), /alice@|private\.png|图片已省略|仅内部|mailto:/)
    assert.equal(await preview.locator("[data-copy-column], [aria-keyshortcuts], [role=checkbox]").count(), 0)
    assert.equal(await button(preview, "复制所选").count(), 0)
    assert.deepEqual(writes, [endpoint, endpoint, endpoint])
    assert.deepEqual(scriptRequests, [], "ordinary display rules must not load the sandbox or request a transform read")
    assert.deepEqual(errors, [])
}
