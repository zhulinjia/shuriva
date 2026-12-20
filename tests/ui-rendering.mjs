// node --import tsx tests/ui-rendering.mjs [--timing]
// Keep function names for Chromium coverage. No production instrumentation or external services.
import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { build } from "vite"
import config from "../vite.config.ts"

const origin = "https://shuriva.test"
const updatedAt = new Date().toISOString()
const sources = Array.from({ length: 40 }, (_, i) => ({
    id: crypto.randomUUID(), name: "ABC" + i, engine: "sqlite", createdAt: updatedAt,
}))
const serviceId = crypto.randomUUID()
const providers = {
    activeServiceId: serviceId,
    providers: [{ serviceId, configured: true, provider: "custom", serviceName: "Demo", baseUrl: origin,
        revision: 1, models: [{ id: "demo", label: "Demo", enabled: true }], defaultModel: "demo" }],
}
const catalog = sources.map(({ id }, i) => ({
    id: crypto.randomUUID(), updatedAt, revision: 1, title: "ABC" + i, description: "", organizationRevision: 0,
    datasourceIds: [id], componentCount: 1, favorite: false, unavailable: false,
}))
const schema = {
    warnings: [], preferences: { revision: 0, tables: [], relations: [], aiScope: { mode: "all", tables: [] } },
    tables: [{ name: "records", kind: "table", columns: Array.from({ length: 100 }, (_, i) => ({ name: "col" + i, type: "TEXT" })) }],
}
const id = catalog[0].id
const path = "/api/workspaces/" + id
const pageFilters = [{ id: "state", label: "页面状态", field: "status", operator: "eq", valueType: "text" }]

function fixture(count, height, width, filtered) {
    const fields = ["id", "name", "status", ...Array.from({ length: width - 3 }, (_, i) => "field_" + i)]
    const queries = Array.from({ length: count }, (_, i) => ({
        id: "q" + i, datasourceId: sources[0].id, table: "records" + i,
        fields, limit: height, orderBy: { field: "id", direction: "asc" },
    }))
    const components = queries.map((query, i) => ({
        id: "list" + i, type: "table", title: "Table" + i, queryId: query.id, pageFilters: filtered ? pageFilters : undefined,
    }))
    const rows = Array.from({ length: height }, (_, j) =>
        Object.fromEntries(fields.map((name, i) => [name, i === 1 ? "list-" + j : i === 2 ? "done" : i + j + 1])))
    return { workspace: { id, revision: 1, updatedAt, document: { title: "Demo", version: 2, queries, components } }, rows }
}

// Use a minified build without coverage when collecting timings. Assertions cover
// the complete page and its interactions. Milliseconds are machine dependent.
async function timeWidePage(page, reads) {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
    await page.addInitScript(() => {
        const sample = window.tableTiming = { clicks: [], frames: [], long: [], checked: [], pointerFrames: [] }
        new PerformanceObserver(list => {
            for (const entry of list.getEntries()) sample.long.push([entry.startTime, entry.duration])
        }).observe({ type: "longtask" })
        const observer = new MutationObserver(() => {
            const body = document.querySelector("tbody")
            if (!body?.rows[0]?.cells[100]) return
            // Track a viewport's worth of complete rows separately from the first row.
            if (body.rows[16]?.cells[100]) sample.first17 ??= performance.now()
            if (sample.first === undefined) {
                sample.first = performance.now()
                requestAnimationFrame(() => requestAnimationFrame(() => { sample.firstFrame = performance.now() }))
            }
            if (body.getAttribute("aria-busy") === "true" || !body.rows[199]?.cells[100]) return
            observer.disconnect()
            sample.complete = performance.now()
            requestAnimationFrame(() => requestAnimationFrame(() => { sample.frame = performance.now() }))
        })
        observer.observe(document, { childList: true, subtree: true })
        let pointerDown
        addEventListener("pointerdown", event => { pointerDown = event.timeStamp }, true)
        addEventListener("click", event => {
            if (!event.target.closest('tbody [role="checkbox"]')) return
            const start = performance.now()
            requestAnimationFrame(() => {
                sample.clicks.push(Math.round(performance.now() - start))
                sample.pointerFrames.push(Math.round(performance.now() - pointerDown))
                requestAnimationFrame(() => {
                    sample.frames.push(Math.round(performance.now() - start))
                    const box = document.querySelector('tbody tr:first-child [role="checkbox"]')
                    sample.checked.push(document.activeElement === box && box.getAttribute("aria-checked"))
                })
            })
        }, true)
    })
    await page.goto(origin + "/community?workspace=" + id)
    await page.waitForFunction(() => window.tableTiming.frame)
    await wait(500)
    assert.equal(await page.locator("tbody td").count(), 20200)
    assert.equal(await page.locator("tbody tr:last-child td:last-child").textContent(), "299")
    await page.getByRole("button", { name: "展开 AI", exact: true }).click()
    await page.waitForLoadState("networkidle")
    const checkbox = page.getByRole("checkbox", { name: "选择第 1 行", exact: true })
    // Resolve the hit target once. Repeated role queries over 20,000 cells distort long-task counts.
    const rect = await checkbox.boundingBox()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    await page.mouse.move(x, y)
    await wait(350)
    const start = await page.evaluate(() => performance.now())
    reads.length = 0
    for (let i = 0; i < 8; i++) {
        await page.mouse.click(x, y)
        await wait(230)
    }
    assert.equal(reads.length, 0)
    const stats = await page.evaluate(start => {
        const query = performance.getEntriesByType("resource").find(item => item.name.endsWith("/query")).responseEnd
        const { first, first17, firstFrame, complete, frame, clicks, pointerFrames, frames, checked, long } = window.tableTiming
        const mount = long.filter(([time, duration]) => time + duration >= query && time < frame)
        return {
            firstRow: Math.round(first - query), firstFrame: Math.round(firstFrame - query),
            first17: Math.round(first17 - query), allRows: Math.round(complete - query),
            navigationToAllRows: Math.round(complete), nextPaint: Math.round(frame - query),
            mountTasks: mount.length,
            blocking: Math.round(mount.reduce((sum, [, duration]) => sum + duration - 50, 0)),
            longestMountTask: Math.round(Math.max(0, ...mount.map(([, duration]) => duration))),
            clicks, pointerFrames, frames, checked, selectionTasks: long.filter(([time]) => time >= start).map(([, duration]) => Math.round(duration)),
        }
    }, start)
    assert.equal(stats.frames.length, 8)
    const { checked, ...timings } = stats
    assert.deepEqual(checked, Array.from({ length: 8 }, (_, i) => String(i % 2 === 0)))
    const controls = await timePageControls(page, wait)
    assert.equal(reads.length, 0)
    return { ...timings, ...controls }
}

// Keep bulk selection and large scroll jumps separate from single-row latency.
async function timePageControls(page, wait) {
    await page.mouse.move(0, 0)
    await wait(300)
    const scroll = await page.evaluate(async () => {
        const viewport = document.querySelector('[data-slot="table-container"]')
        const first = performance.now()
        const frames = []
        for (let i = 0; i < 6; i++) {
            const start = performance.now()
            viewport.scrollTo(i % 2 ? 0 : 6600, i % 2 ? 0 : viewport.scrollHeight)
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
            frames.push(Math.round(performance.now() - start))
        }
        await new Promise(resolve => setTimeout(resolve, 300))
        const tasks = window.tableTiming.long.filter(([time]) => time >= first).map(([, duration]) => duration)
        return { scrollFrames: frames, scrollTasks: tasks }
    })
    const box = await page.locator('thead [role="checkbox"]').boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await wait(250)
    const first = await page.evaluate(() => {
        const sample = window.tableTiming
        sample.all = []
        sample.tail = []
        addEventListener("click", event => {
            if (!event.target.closest('thead [role="checkbox"]')) return
            const start = performance.now()
            requestAnimationFrame(() => {
                sample.all.push(Math.round(performance.now() - start))
                sample.tail.push(document.querySelector('tbody tr:last-child [role="checkbox"]').getAttribute("aria-checked"))
            })
        }, true)
        return performance.now()
    })
    for (let i = 0; i < 4; i++) {
        await page.mouse.click(x, y)
        await wait(300)
    }
    const { all, tail, tasks } = await page.evaluate(first => {
        const { all, tail, long } = window.tableTiming
        return { all, tail, tasks: long.filter(([time]) => time >= first).map(([, duration]) => duration) }
    }, first)
    assert.deepEqual(tail, ["true", "false", "true", "false"])
    return { ...scroll, allClicks: all, allTasks: tasks }
}

async function measure(page, files, timing) {
    let data = fixture(3, 10, 3, true)
    const reads = []
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    await page.route("**/*", async route => {
        const request = route.request()
        const url = new URL(request.url())
        const p = url.pathname
        if (url.origin !== origin) return route.abort()
        if (p.startsWith("/api/")) {
            reads.push(p)
            const response = {
                "/api/auth/session": { username: "demo" }, "/api/workspaces": catalog, "/api/workspaces/trash": [],
                "/api/datasources": sources, ["/api/datasources/" + sources[0].id + "/schema"]: schema,
                "/api/settings/ai/providers": providers, [path]: data.workspace,
                [path + "/query"]: { rows: data.rows, hasMore: false },
            }[p]
            if (!response) errors.push(p)
            return route.fulfill({ status: response ? 200 : 404, json: response ?? {} })
        }
        const file = files.get(p === "/community" ? "/index.html" : p)
        if (!file) return route.fulfill({ status: 204 })
        const body = file.type === "chunk" ? file.code : file.source
        const contentType = file.fileName.endsWith(".js") ? "application/javascript" : file.fileName.endsWith(".css")
            ? "text/css" : file.fileName.endsWith(".html") ? "text/html;charset=utf-8" : "font/woff2"
        return route.fulfill({ body: typeof body === "string" ? body : Buffer.from(body), contentType })
    })
    if (timing) {
        data = fixture(1, 200, 100, true)
        if (timing === "pinned") {
            data.workspace.document.components[0].columns = [{ field: "id", pin: "left" }, { field: "status", format: "badge" }]
        }
        console.log(timing, JSON.stringify(await timeWidePage(page, reads)))
        assert.deepEqual(errors, [])
        return
    }
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Profiler.enable")
    await cdp.send("Profiler.startPreciseCoverage", { callCount: true })
    const button = name => page.getByRole("button", { name, exact: true })
    const type = (field, value) => field.pressSequentially(value, { delay: 70 })
    const settle = () => page.evaluate(() => new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
    const seen = new Set()
    async function sample(label, action, limits, requests = 0) {
        await settle()
        await cdp.send("Profiler.takePreciseCoverage")
        reads.length = 0
        await action()
        await settle()
        const { result } = await cdp.send("Profiler.takePreciseCoverage")
        const counts = Object.fromEntries(Object.keys(limits).map(name => [name, 0]))
        for (const script of result) {
            for (const { functionName, ranges } of script.functions) {
                seen.add(functionName)
                if (Object.hasOwn(counts, functionName)) counts[functionName] += ranges[0].count
            }
        }
        console.log(label, counts, "requests", reads.length)
        if (reads.length !== requests) errors.push(label + " unexpected requests " + reads.join(", "))
        for (const [key, limit] of Object.entries(limits)) {
            if (counts[key] > limit) errors.push(label + " " + key + " > " + limit)
        }
    }
    async function visit(query = "") {
        await page.goto(origin + "/community" + query)
        await page.waitForLoadState("networkidle")
        const { result } = await cdp.send("Profiler.takePreciseCoverage")
        for (const script of result) for (const fn of script.functions) seen.add(fn.functionName)
    }
    await visit()
    await sample("catalog", () => type(page.getByLabel("搜索工作台"), "ABC"), { WorkspaceCatalogCard: 0 })
    assert.equal(await page.locator('ul[aria-label="工作台列表"] > li').count(), 40)
    await visit("?section=sources")
    await sample("sources", () => type(page.getByLabel("搜索数据源"), "ABC"), { DirectoryRow: 0 })
    await button("查看结构").first().click()
    await button("编辑说明").click()
    const field = page.getByLabel("字段 col0 的业务说明")
    await field.fill("1")
    await sample("field", () => type(field, "abcd"), {
        ColumnField: 4, DirectoryRow: 0, SourceDirectory: 0, SourceRules: 0, SourceRelations: 0, RelationSuggestions: 0,
    })
    assert.equal(await field.inputValue(), "1abcd")
    await visit("?workspace=new")
    await sample("create", () => type(page.locator("#create-prompt"), "abcd"), { TrendTemplate: 0, ExampleScenarios: 0 })
    await visit("?workspace=" + id)
    assert.equal(await page.locator("tbody tr").count(), 30)
    const firstTable = page.getByRole("region", { name: "Table0", exact: true })
    const search = firstTable.getByRole("searchbox", { name: "搜索表格" })
    await search.fill("list")
    await sample("search", async () => {
        const response = page.waitForResponse(r => r.url() === origin + path + "/query")
        await search.press("Enter")
        assert.equal((await response).request().postDataJSON().componentId, "list0")
        await firstTable.locator('table[aria-busy="false"] tbody:not([inert])').waitFor()
    }, { renderTableValue: 30, cellContent: 30 }, 1)
    await sample("repeat", () => search.press("Enter"), { WorkspaceRows: 0, renderTableValue: 0 })
    await button("展开 AI").click()
    await page.waitForLoadState("networkidle")
    const prompt = page.getByLabel("描述工作台需求", { exact: true })
    await prompt.focus()
    const divider = page.getByRole("separator", { name: "调整 AI 侧栏宽度" })
    await sample("resize", async () => {
        const { x, y } = await divider.boundingBox()
        await page.mouse.move(x + 3, y + 50)
        await page.mouse.down()
        await page.mouse.move(x - 77, y + 50, { steps: 10 })
        await page.mouse.up()
    }, { WorkspaceRows: 0, renderTableValue: 0, cellContent: 0 })
    assert.ok(Number(await divider.getAttribute("aria-valuenow")) > 400)
    data = fixture(1, 200, 100, true)
    for (const row of data.rows.slice(-4)) row.name = "long-" + "W".repeat(120)
    await page.addInitScript(() => {
        const printing = new URLSearchParams(location.search).get("scenario") === "print"
        const observer = new MutationObserver(() => {
            const viewport = document.querySelector("tr[data-pending-row]")?.closest('[data-slot="table-container"]')
            if (!viewport) return
            observer.disconnect()
            if (printing) {
                viewport.scrollTop = viewport.scrollHeight
                viewport.dispatchEvent(new Event("scroll"))
                viewport.scrollTop -= 120
                window.dispatchEvent(new Event("beforeprint"))
                window.printGap = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
                window.printComplete = !viewport.querySelector("tr[data-pending-row]") && viewport.querySelectorAll("tbody td").length === 20200
                return
            }
            // Simulate a wheel jump applied by the compositor against a slightly
            // shorter frame, then let the wrapping rows increase the height again.
            viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 100000 }))
            viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 56
        })
        observer.observe(document, { subtree: true, childList: true })
    })
    await visit("?workspace=" + id)
    await page.locator("tbody:not([aria-busy]) tr:nth-child(200) td:nth-child(101)").waitFor()
    assert.ok(await page.locator('[data-slot="table-container"]').evaluate(el =>
        el.scrollTop > 0 && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1))
    await button("展开 AI").click()
    await prompt.focus()
    assert.equal(await page.locator("tbody td").count(), 20200)
    await sample("wide AI", () => type(prompt, "gh"), {
        WorkspacePreview: 0, WorkspaceRows: 0, renderTableValue: 0, LiveAiSidebar: 0, InstructionForm: 2,
    })
    assert.equal(await prompt.inputValue(), "gh")
    const first = page.getByRole("checkbox", { name: "选择第 1 行", exact: true })
    await sample("wide select", () => first.click(), {
        renderTableValue: 0, cellContent: 0, displayPage: 0, RowCheckbox: 1, WorkspaceRow: 1, RowCells: 0,
    })
    assert.ok(await first.isChecked())
    data = fixture(1, 200, 100, true)
    data.workspace.document.components[0].columns = [{ field: "id", pin: "left" }, { field: "status", format: "badge" }]
    await visit("?workspace=" + id + "&scenario=print")
    await page.waitForFunction(() => window.printGap !== undefined)
    assert.ok(await page.evaluate(() => window.printGap > 0 && window.printComplete))
    for (const name of ["WorkspaceCatalogCard", "DirectoryRow", "ColumnField", "renderTableValue", "WorkspaceRows",
        "cellContent", "SourceDirectory", "SourceRules", "SourceRelations", "RelationSuggestions", "WorkspacePreview",
        "LiveAiSidebar", "InstructionForm", "TrendTemplate", "ExampleScenarios", "displayPage", "RowCheckbox", "WorkspaceRow", "RowCells"]) {
        assert.ok(seen.has(name), "Missing coverage for " + name)
    }
    assert.deepEqual(errors, [])
}

const timing = process.argv.includes("--timing")
const { output } = await build({ ...config, configFile: false, envFile: false, publicDir: false, logLevel: "error",
    build: { ...config.build, ...(timing ? {} : { minify: false }), write: false } })
const browser = await chromium.launch({ channel: process.env.SHURIVA_BROWSER_CHANNEL || "chrome",
    executablePath: process.env.SHURIVA_BROWSER_EXECUTABLE })
try {
    const files = new Map(output.map(file => ["/" + file.fileName, file]))
    for (const mode of timing ? ["plain", "pinned"] : [undefined]) {
        const page = await browser.newPage({ viewport: { width: 1440, height: 880 } })
        await measure(page, files, mode)
        await page.close()
    }
} finally {
    await browser.close()
}
