import { fixtureAccess } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

// Hold a real SQLite page past cancellation to exercise both the signal and the late-response guard.
async function holdNextChildPage(page) {
    await page.evaluate(() => {
        const fetch = window.fetch.bind(window)
        const hold = Promise.withResolvers()
        window.fetch = async (input, init) => {
            if (!String(input).endsWith("/query") || init.headers["x-shuriva-page-info"] === "total" || JSON.parse(init.body).componentId !== "payments") return fetch(input, init)
            window.fetch = fetch
            const response = await fetch(input, { ...init, signal: undefined })
            window.latePage = { signal: init.signal, release: hold.resolve }
            await hold.promise
            return response
        }
    })
}

export default async function relatedRows(page, origin) {
    await page.clock.install()
    page.setDefaultTimeout(30_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { relatedPath } = await info()
    const fixture = async (action) => {
        const response = await page.request.post(origin + "/test-related/" + action, { headers: { origin, "x-shuriva-request": "1" } })
        assert.ok(response.ok(), await response.text())
    }
    const button = (name, root = page) => root.getByRole("button", { name, exact: true })
    const members = page.getByRole("region", { name: "会员列表", exact: true })
    const payments = page.getByRole("region", { name: "成功流水", exact: true })
    const select = (id) => button("查看关联记录：" + id, members).click()
    const reads = []
    const errors = []
    let turns = 0
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname
        if (path === "/api/assistant/turns") turns++
        if (request.headers()["x-shuriva-page-info"] === "total") return
        if (path === "/api/workspaces/preview" || path.endsWith("/query")) reads.push(request.postDataJSON())
    })
    const childReads = () => reads.filter((read) => read.componentId === "payments")
    async function waiting() {
        await payments.getByText(/请先在「会员列表」中选择一行/).waitFor()
        assert.equal(await payments.getByRole("table").count(), 0)
        // The script editor belongs to the component. Row, query and paging controls require a selected parent.
        const buttons = payments.getByRole("button")
        assert.equal(await buttons.count(), await button("显示脚本 · 成功流水", payments).count())
        assert.equal(await members.getByRole("button", { pressed: true }).count(), 0)
    }
    async function showRows(...cells) {
        if (cells.length) {
            // The previous rows may still have the same text while the retry is in flight.
            await payments.locator('table[aria-busy="false"] tbody:not([inert])').getByRole("cell", { name: cells[0], exact: true }).waitFor()
        } else await payments.getByText("没有符合条件的数据。").waitFor()
        assert.deepEqual(await payments.getByRole("cell").filter({ hasNot: page.getByRole("checkbox") }).allTextContents(), cells)
    }
    async function changeParent(action) {
        const count = childReads().length
        const response = page.waitForResponse((res) => res.url().endsWith("/query") && res.request().postDataJSON().componentId === "members")
        await action()
        await waiting()
        assert.ok((await response).ok())
        await members.locator('table[aria-busy="false"] tbody:not([inert])').getByRole("cell").first().waitFor()
        assert.equal(childReads().length, count, "The child must wait for a new selection")
    }

    await page.goto(origin + "/community?workspace=new")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await button("登录").click()
    await page.getByRole("textbox", { name: "描述你想完成的业务任务" }).fill("按会员查看成功流水，state=PAID")
    await button("选择数据源").click()
    const dialog = page.getByRole("dialog")
    await button("添加数据源", dialog).click()
    await dialog.getByLabel("名称", { exact: true }).fill("关联验收库")
    await dialog.getByLabel("服务器上的数据库文件路径").fill(relatedPath)
    const added = page.waitForResponse(r => r.url() === origin + "/api/datasources" && r.request().method() === "POST")
    await button("测试并添加", dialog).click()
    const source = await (await added).json()
    const { tables, preferences } = await (await page.request.get(origin + "/api/datasources/" + source.id + "/schema")).json()
    assert.deepEqual(preferences.access, fixtureAccess(tables))
    await dialog.getByLabel("选择 关联验收库").check()
    await button("确认选择", dialog).click()
    const response = page.waitForResponse(origin + "/api/assistant/turns")
    await button("发送").click()
    const generated = await (await response).json()
    const draft = generated.blocks?.find((block) => block.kind === "draft")?.document
    assert.equal(draft?.title, "会员与流水", JSON.stringify(generated))
    await waiting()
    await members.getByRole("cell", { name: "小林", exact: true }).nth(1).waitFor()
    assert.deepEqual(reads.map((request) => request.componentId), ["members"])
    const checkedMember = members.getByRole("checkbox", { name: "选择第 1 行", exact: true })
    await checkedMember.click()
    await select(1)
    await showRows("13", "130", "12", "120")
    await members.getByText("收起关联", { exact: true }).waitFor()
    assert.ok(await checkedMember.isChecked())
    await payments.getByText("共 3 条", { exact: true }).waitFor()
    assert.deepEqual(childReads().at(-1).params.parent, { key: 1, controls: {} })
    const [inspected] = await Promise.all([
        page.waitForResponse(origin + "/api/workspaces/query-details"),
        button("SQL 查询详情", payments).click(),
    ])
    assert.equal(inspected.status(), 200)
    assert.equal(inspected.request().postDataJSON().kind, "draft")
    assert.deepEqual(inspected.request().postDataJSON().params.parent, { key: 1, controls: {} })
    assert.match((await inspected.json()).sql, /EXISTS \(SELECT/)
    const inspection = page.getByRole("dialog", { name: "查询详情" })
    await inspection.getByRole("button", { name: "复制 SQL" }).waitFor()
    await page.keyboard.press("Escape")
    await inspection.waitFor({ state: "hidden" })
    await button("下一页", payments).click()
    await showRows("11", "110")
    assert.equal(childReads().at(-1).params.offset, 2)
    await select(2)
    await showRows("21", "210")
    await payments.getByText("共 1 条", { exact: true }).waitFor()
    assert.equal(childReads().at(-1).params.offset, 0)
    await select(2)
    await waiting()
    assert.ok(await checkedMember.isChecked())
    await button("清空选择", members).click()
    assert.equal(await checkedMember.isChecked(), false)
    await select(1)
    await showRows("13", "130", "12", "120")

    const saving = page.waitForResponse((r) => r.url() === origin + "/api/workspaces" && r.request().method() === "POST")
    await button("保存工作台").click()
    const save = await saving
    const saved = await save.json()
    assert.deepEqual(save.request().postDataJSON(), draft)
    assert.deepEqual(saved.document, draft)
    assert.doesNotMatch(JSON.stringify(saved.document), /小林|小周|"parent"|"rowKey"/)
    await button("保存工作台").waitFor({ state: "hidden" })
    await button("收起 AI").waitFor()
    await waiting()
    const { generationRequests } = await info()
    await fixture("model-off")
    await button("返回工作台列表").click()
    const beforeReopen = reads.length
    await page.getByRole("main").getByRole("button", { name: "会员与流水", exact: true }).click()
    await waiting()
    await button("查看关联记录：1", members).waitFor()
    assert.deepEqual(reads.slice(beforeReopen).map((request) => request.componentId), ["members"])
    await select(1)
    await showRows("13", "130", "12", "120")
    await holdNextChildPage(page)
    await button("下一页", payments).click()
    await page.waitForFunction(() => !!window.latePage)
    await payments.locator('table[aria-busy="true"] tbody[inert]').waitFor()
    assert.equal(await payments.locator("tbody tr").count(), 2)
    const switched = Promise.withResolvers()
    await page.route(origin + "/api/workspaces/" + saved.id + "/query", async (route) => {
        await switched.promise
        await route.continue()
    }, { times: 1 })
    try {
        await select(2)
        await payments.getByText("正在读取数据…").waitFor()
        assert.equal(await payments.locator("tbody").count(), 0)
    } finally {
        switched.resolve()
    }
    await showRows("21", "210")
    assert.ok(await page.evaluate(() => window.latePage.signal.aborted))
    await page.evaluate(async () => {
        window.latePage.release()
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await showRows("21", "210")

    await changeParent(() => button("下一页", members).click())
    await select(3)
    await showRows()
    await changeParent(() => button("上一页", members).click())
    await select(1)
    await showRows("13", "130", "12", "120")
    await changeParent(() => button("id", members).click())
    assert.deepEqual(reads.at(-1).params.orderBy, { field: "id", direction: "desc" })
    await select(2)
    await showRows("21", "210")
    await members.getByLabel("会员昵称").fill("小林")
    await changeParent(() => button("应用筛选", members).click())
    await select(1)
    await showRows("13", "130", "12", "120")
    assert.deepEqual(childReads().at(-1).params.parent, { key: 1, controls: { nickname: "小林" } })
    await button("amount", payments).click()
    await showRows("11", "110", "12", "120")
    await button("下一页", payments).click()
    await showRows("13", "130")
    assert.deepEqual(childReads().at(-1).params.orderBy, { field: "amount", direction: "asc" })
    assert.equal(childReads().at(-1).params.parent.key, 1)
    await setAutoRefresh(page, members, 30)
    const beforeTick = reads.length
    await page.clock.fastForward(31_000)
    await showRows("13", "130")
    assert.equal(reads.length, beforeTick, "Parent refresh must pause while viewing a related row")
    await select(1)
    await waiting()
    await changeParent(() => page.clock.fastForward(31_000))
    await setAutoRefresh(page, members, 0)

    await page.setViewportSize({ width: 375, height: 667 })
    await select(2)
    await showRows("21", "210")
    assert.equal(childReads().at(-1).params.offset, 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    for (const block of [members, payments]) {
        assert.ok(await block.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
    }
    const url = origin + "/api/workspaces/" + saved.id + "/query"
    await page.route(url, (route) => route.fulfill({ status: 503, json: { error: "临时离线" } }), { times: 1 })
    await setAutoRefresh(page, payments, 30)
    await page.clock.fastForward(31_000)
    await payments.getByRole("alert").waitFor()
    await payments.getByText(/仍显示上次结果/).waitFor()
    assert.equal(await payments.locator("tbody[inert] tr").count(), 1)
    await button("重试", payments).click()
    await showRows("21", "210")
    await fixture("revoke")
    const denied = page.waitForResponse(url)
    await page.clock.fastForward(31_000)
    const failure = await denied
    assert.ok(!failure.ok())
    assert.equal((await failure.json()).rows, undefined)
    await payments.getByRole("alert").waitFor()
    assert.match(await payments.getByRole("alert").innerText(), /主键|重新绑定/)
    assert.equal(await payments.getByText(/已选择「/).count(), 0)
    assert.equal(await payments.getByRole("table").count(), 0)
    assert.equal(await button("下一页", payments).count(), 0)
    await changeParent(() => button("清空条件", members).click())
    await fixture("restore")
    await select(2)
    await showRows("21", "210")
    await page.reload()
    await waiting()
    await button("查看关联记录：1", members).waitFor()
    assert.equal(reads.at(-1).componentId, "members")
    assert.ok(childReads().every(({ params }) => params.parent && params.rowKey === undefined))
    assert.ok(reads.slice(beforeReopen).every(({ revision, document }) => revision === saved.revision && !document))
    assert.equal(turns, 1, "The read-only query should not trigger another confirmation turn")
    assert.equal((await info()).generationRequests, generationRequests)
    // A child-specific page control applies to its own pages, without clearing the parent selection.
    const childOnly = { ...saved.document, components: saved.document.components.map(c => c.id !== "payments" ? c : {
        ...c, pageFilters: [{ id: "paymentState", label: "关联状态", field: "state", operator: "eq", valueType: "text" }],
    }) }
    const another = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" }, data: childOnly,
    })
    assert.ok(another.ok(), await another.text())
    await page.goto(origin + "/community?workspace=" + (await another.json()).id)
    await select(1)
    await showRows("13", "130", "12", "120")
    await button("下一页", payments).click()
    await showRows("11", "110")
    await page.getByLabel("关联状态", { exact: true }).fill("OTHER")
    await button("应用页面筛选").click()
    await showRows()
    assert.equal(childReads().at(-1).params.controls.paymentState, "OTHER")
    assert.equal(childReads().at(-1).params.offset ?? 0, 0)
    assert.equal(childReads().at(-1).params.parent.key, 1)
    await button("清空页面筛选").click()
    await showRows("13", "130", "12", "120")
    // The card omits the identity. The relationship still resolves the correct member
    // among duplicate names without printing its key in either component.
    const cards = await page.request.post(origin + "/api/workspaces", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { ...saved.document, components: saved.document.components.map(c => c.id === "members" ?
            { ...c, recordView: { kind: "cards", titleField: "nickname", sections: [] } } : c) },
    })
    assert.ok(cards.ok(), await cards.text())
    await page.goto(origin + "/community?workspace=" + (await cards.json()).id)
    await button("查看关联记录", members).nth(1).click()
    await showRows("21", "210")
    assert.equal(childReads().at(-1).params.parent.key, 2)
    assert.equal(await payments.getByText(/已选择「会员列表」/).innerText(), "已选择「会员列表」中的 id")
    assert.deepEqual(errors, [])
}
