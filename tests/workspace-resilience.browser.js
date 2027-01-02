import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { setAutoRefresh } from "./fixtures/auto-refresh.js"

const button = (area, name) => area.getByRole("button", { name, exact: true })
const cell = (area, name) => area.getByRole("cell", { name, exact: true })
const ready = area => area.locator('table[aria-busy="false"] tbody:not([inert])').waitFor()
const selected = area => area.getByRole("checkbox", { name: "选择第 1 行", exact: true })

async function search(area, value) {
    const input = area.getByLabel("搜索表格")
    await input.fill(value)
    await input.press("Enter")
}

async function setup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const result = await page.request.post(origin + path, { headers, data })
        assert.ok(result.ok(), await result.text())
        return result.json()
    }
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await info()
    const [first] = await (await page.request.get(origin + "/api/datasources")).json()
    const second = await post("/api/datasources", { name: "付款测试库", engine: "sqlite", config: { path: paymentPath } })
    const saved = await post("/api/workspaces", {
        version: 3, title: "双来源稳定性",
        queries: [
            {
                id: "records",
                datasourceId: first.id,
                table: "records",
                fields: ["id", "name", "status"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records",
                identity: "id",
            },
            {
                id: "payments",
                datasourceId: second.id,
                table: "payments",
                fields: ["payment_id", "user_id", "state"],
                operation: { id: "data.query", version: 2 },
                sql: "SELECT payment_id, user_id, state FROM payments",
            },
        ],
        components: [
            { id: "roster", queryId: "records", type: "table", title: "记录列表" },
            { id: "ledger", queryId: "payments", type: "table", title: "支付列表" },
        ],
    })
    const workspace = origin + "/api/workspaces/" + saved.id
    const endpoint = workspace + "/query"
    const roster = page.getByRole("region", { name: "记录列表", exact: true })
    const ledger = page.getByRole("region", { name: "支付列表", exact: true })
    const requests = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === endpoint) requests.push(request.postDataJSON().componentId)
        if (["PUT", "PATCH", "DELETE"].includes(request.method())) errors.push(request.method())
    })
    const response = id => page.waitForResponse(result => result.url() === endpoint && result.request().postDataJSON().componentId === id)
    await page.goto(origin + "/community?workspace=" + saved.id)
    await cell(roster, "Beta").waitFor()
    await cell(ledger, "member-only-102").waitFor()
    return { info, post, requests, errors, response, endpoint, workspace, saved, roster, ledger, paymentPath }
}

async function overlappingRefreshes(page, { roster, ledger, requests, response }) {
    await setAutoRefresh(page, roster, 30)
    await setAutoRefresh(page, ledger, 30)
    // Hold a real SQLite response past the abort. Exercise the stale-result guard independently of network cancellation.
    await page.evaluate(() => {
        const fetch = window.fetch.bind(window)
        const pending = Promise.withResolvers()
        window.fetch = async (input, init) => {
            if (!String(input).endsWith("/query") || JSON.parse(init.body).componentId !== "roster") return fetch(input, init)
            window.fetch = fetch
            const result = await fetch(input, { ...init, signal: undefined })
            window.delayedPage = { signal: init.signal, release: pending.resolve }
            await pending.promise
            return result
        }
    })
    requests.length = 0
    const tick = async () => {
        const [read] = await Promise.all([response("ledger"), page.clock.fastForward(31_000)])
        assert.ok(read.ok())
        await ready(ledger)
    }
    await tick()
    await page.waitForFunction(() => !!window.delayedPage)
    try {
        await roster.locator('table[aria-busy="true"] tbody[inert]').waitFor()
        assert.ok(await button(roster, "立即刷新").isDisabled())
        for (let i = 0; i < 3; i++) await tick()
        assert.equal(requests.filter(id => id === "roster").length, 1, "A pending refresh cannot launch another one")
        assert.equal(requests.filter(id => id === "ledger").length, 4)
        await search(roster, "Beta")
        await cell(roster, "Alpha").waitFor({ state: "hidden" })
        await ready(roster)
        await selected(roster).check()
        assert.ok(await page.evaluate(() => window.delayedPage.signal.aborted))
    } finally {
        await page.evaluate(() => window.delayedPage.release())
    }
    await tick()
    await cell(roster, "Beta").waitFor()
    assert.equal(await roster.locator("tbody tr").count(), 1)
    assert.ok(await selected(roster).isChecked())
    assert.equal(requests.filter(id => id === "roster").length, 2, "Selected rows suspend the timer")
    await setAutoRefresh(page, roster, 0)
    await setAutoRefresh(page, ledger, 0)
}

async function interruptedRequest(page, { roster, ledger, response, requests, endpoint }) {
    const before = requests.filter(id => id === "roster").length
    await page.route(endpoint, route => route.abort("timedout"), { times: 1 })
    await button(ledger, "立即刷新").click()
    await ledger.getByRole("alert").getByText(/仍显示上次结果/).waitFor()
    const [retry] = await Promise.all([response("ledger"), button(ledger, "重试").click()])
    assert.ok(retry.ok())
    await ledger.getByRole("alert").waitFor({ state: "hidden" })
    await ready(ledger)
    await cell(ledger, "member-only-102").waitFor()
    assert.equal(requests.filter(id => id === "roster").length, before)
    assert.ok(await selected(roster).isChecked())
}

async function isolatedFailure(page, { roster, ledger, response, requests, paymentPath }) {
    const before = requests.filter(id => id === "roster").length
    const lock = new Database(paymentPath, { fileMustExist: true })
    try {
        // Block only the disposable second database. No rows are changed.
        lock.exec("BEGIN EXCLUSIVE")
        const failed = response("ledger")
        await button(ledger, "立即刷新").click()
        await ledger.locator('table[aria-busy="true"]').waitFor()
        await button(roster, "清空选择").click()
        await search(roster, "Gamma")
        await cell(roster, "Gamma").waitFor()
        await selected(roster).check()
        assert.ok((await failed).status() >= 500)
        await button(ledger, "重试").waitFor()
        assert.ok(await selected(roster).isChecked())
    } finally {
        if (lock.inTransaction) lock.exec("ROLLBACK")
        lock.close()
    }
    const [retry] = await Promise.all([response("ledger"), button(ledger, "重试").click()])
    assert.ok(retry.ok())
    await ledger.getByRole("alert").waitFor({ state: "hidden" })
    await ready(ledger)
    await cell(ledger, "member-only-102").waitFor()
    assert.equal(await ledger.getByLabel("搜索表格").inputValue(), "FAILED")
    assert.equal(requests.filter(id => id === "roster").length, before + 1)
    assert.ok(await selected(roster).isChecked())
    assert.equal(await roster.getByLabel("搜索表格").inputValue(), "Gamma")
    assert.equal(await roster.getByRole("alert").count(), 0)
}

async function modelFailure(page, origin, { roster, ledger, post, info }) {
    const { generationRequests } = await info()
    await post("/test-related/model-off")
    await button(page, "展开 AI").click()
    const prompt = page.getByLabel("描述工作台需求", { exact: true })
    const instruction = "请给记录列表设置中文列名"
    await prompt.fill(instruction)
    const [failed] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + "/api/assistant/turns"), button(page, "发送").click(),
    ])
    assert.equal(failed.status(), 502)
    assert.equal((await failed.json()).code, "ai_provider_unavailable")
    await page.getByRole("alert").filter({ hasText: "模型服务暂时不可用" }).waitFor()
    assert.ok(await selected(roster).isChecked())
    await button(roster, "清空选择").click()
    await search(roster, "Alpha")
    await cell(roster, "Alpha").waitFor()
    await search(ledger, "FAILED")
    await ledger.getByText("共 1 条", { exact: true }).waitFor()
    await cell(ledger, "member-only-102").waitFor()
    assert.equal(await prompt.inputValue(), instruction)
    await button(page, "收起 AI").click()
    await selected(roster).check()
    const after = await info()
    assert.equal(after.generationRequests, generationRequests + 1)
    assert.equal(after.unexpectedRequests, 0)
}

export default async function workspaceResilience(page, origin) {
    page.setDefaultTimeout(15_000)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.clock.install()
    const state = await setup(page, origin)
    await overlappingRefreshes(page, state)
    await interruptedRequest(page, state)
    await modelFailure(page, origin, state)
    await isolatedFailure(page, state)
    assert.deepEqual((await (await page.request.get(state.workspace)).json()).document, state.saved.document)
    assert.deepEqual(state.errors, [])
}
