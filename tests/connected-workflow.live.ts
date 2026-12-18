// Explicit opt-in. No business record, provider response or browser trace is logged.
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { chromium, type Page } from "playwright-core"
import { createApp } from "../server/app.js"
import { createStorage, type Storage } from "../server/storage.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { AuthStore } from "../server/auth/store.js"
import { AdminAccountChange } from "../server/auth/admin-account.js"
import { AiSettingsStore, readConfiguration } from "../server/ai/config-store.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { DatasourceCatalog } from "../server/datasources/catalog.js"
import { MetadataStore } from "../server/datasources/metadata-store.js"
import { SourceAccess } from "../server/datasources/adapters/source-access.js"
import { buildAiMetadata } from "../server/datasources/ai-metadata.js"
import { emptyDatasourcePreferences } from "../shared/datasource-metadata.js"
import { fieldPolicy, tablePolicy } from "../shared/schemas/source-access.js"
import { workspaceResponseSchema } from "../shared/schemas/workspace-response.js"
import { workspaceQueryPageSchema } from "../shared/schemas/workspace-results.js"
import { assistantResponseSchema } from "../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../shared/schemas/workspace.js"
import { exerciseTrace, orderScope } from "./fixtures/connected-traces.js"
import { panelOrder, occupiesCell } from "../shared/workspace-layout.js"

let step = "参数"
const fields = ["id", "createdAt"]

async function prepare(directory: string, scratch: Storage, traces: boolean) {
    step = "只读打开实例"
    const { profile, id, source, preferences } = readInstanceConfiguration(directory, original => {
        const reader = { ...original, seal(): never { throw new Error() } }
        step = "已配置的 DeepSeek"
        const settings = readConfiguration(reader)
        const profiles = Object.entries(settings.profiles).filter(([, p]) => p.provider === "deepseek")
        const active = profiles.find(([id]) => id === settings.activeServiceId) ?? (profiles.length === 1 && profiles[0])
        assert.ok(active)
        const [id, profile] = active
        const config = selectConfig({ version: 4, activeServiceId: id, profiles: { [id]: profile } })
        assert.equal(new URL(config.baseUrl).origin, "https://api.deepseek.com")
        step = "九头虫连接配置"
        const catalog = new DatasourceCatalog(reader)
        const matches = catalog.list().filter(item => item.name === "九头虫" && item.engine === "mysql")
        assert.equal(matches.length, 1)
        const source = catalog.requireSource(matches[0]!.id)
        assert.equal(source.engine, "mysql")
        const preferences = new MetadataStore(reader).read(source.id)
        return { profile, id, source, preferences }
    })
    const adapter = new SourceAccess(scratch)
    try {
        step = "只读结构与当前授权"
        const schema = await adapter.describe(source)
        const current = buildAiMetadata(schema, preferences, source.engine, source.id)
        const allowed = traces ? orderScope : [{ name: "user", columns: fields }]
        const policies = allowed.map(({ name, columns }) => {
            const table = current.tables.find(t => t.name === name)
            assert.ok(table && columns.every(field => table.columns.some(c =>
                c.name === field && c.capabilities?.read !== false && !c.capabilities?.masked)))
            const policy = tablePolicy(preferences.access, name)
            return {
                name, read: true, row: policy?.row, insert: false, update: false, delete: false, fieldDefault: "blocked" as const,
                columns: columns.map(field => ({
                    ...fieldPolicy(policy, field), name: field, read: true, write: false, script: false, export: false,
                })),
            }
        })
        const isolated = new MetadataStore(scratch)
        new DatasourceCatalog(scratch).insert(source)
        const local = isolated.save(source.id, {
            ...emptyDatasourcePreferences(),
            aiScope: { mode: "selected", tables: allowed },
            tables: allowed.map(({ name, columns }) => ({ name, description: name, columns: columns.map(field => ({ name: field, description: field })) })),
            access: { tableDefault: "blocked", exportDefault: false, tables: policies },
        })
        const exposed = buildAiMetadata(schema, local, source.engine, source.id)
        assert.deepEqual(exposed.tables.map(t => t.name).sort(), allowed.map(t => t.name).sort())
        for (const table of exposed.tables) {
            assert.deepEqual(table.columns.map(c => c.name).sort(), allowed.find(t => t.name === table.name)!.columns.toSorted())
        }
        assert.equal(exposed.relations.length, 0)
        new AiSettingsStore(scratch).change(state => {
            state.activeServiceId = id
            state.profiles = { [id]: profile }
        })
        console.log(traces ? "已确认 DeepSeek 和九头虫，限订单相关授权结构，只读" : "已确认 DeepSeek 和九头虫，测试只读范围 user.id、user.createdAt")
    } finally {
        await adapter.close()
    }
}

function dialogue(page: Page, origin: string) {
    let round = 0
    return async (instruction: string) => {
        step = "输入第 " + (++round) + " 轮"
        const field = round <= 2 ? page.getByRole("textbox", { name: "描述你想完成的业务任务" })
            : page.getByLabel("描述工作台需求", { exact: true })
        await field.fill(instruction)
        const incoming = page.waitForResponse(origin + "/api/assistant/turns", { timeout: 180_000 })
        if (round <= 2) await field.press("Enter")
        else await page.getByRole("button", { name: "发送", exact: true }).click()
        step = "处理第 " + round + " 轮"
        const response = await incoming
        const body = await response.json()
        if (!response.ok()) {
            console.error("请求失败", response.status(), /^[a-z_]+$/.test(body.code) ? body.code : "")
            throw new Error()
        }
        const { blocks } = assistantResponseSchema.parse(body)
        console.log("第 %d 轮通过 HTTP 与响应校验，类型 %s", round, blocks.map(b => b.kind).join(","))
        if (round === 1) {
            const schema = blocks.flatMap(b => b.kind === "text" ? [b.text] :
                b.kind === "evidence" ? b.rows.flatMap(row => row.cells) : []).join(" ")
            assert.ok(fields.every(name => schema.includes(name)))
        }
        const draft = blocks.find(b => b.kind === "draft")
        if (draft) assert.ok(draft.document.queries.every(q => !q.sql && q.table === "user"))
        return draft?.document
    }
}

function assertDailyTrend(doc: WorkspaceDocument, chartId: string, listId: string) {
    const order = panelOrder(doc.components.filter(occupiesCell)).map(c => c.id)
    assert.ok(order.indexOf(chartId) >= 0 && order.indexOf(chartId) < order.indexOf(listId))
    const chart = doc.components.find(c => c.id === chartId)
    assert.ok(chart?.type === "chart" && chart.chartType === "line")
    const daily = doc.queries.find(q => q.id === chart.queryId)
    assert.ok(daily?.timeBucket)
    assert.equal(daily.timeBucket.field, "createdAt")
    assert.equal(daily.timeBucket.unit, "day")
    assert.equal(chart.time?.unit ?? daily.timeBucket.unit, "day")
    assert.equal(chart.xField, daily.timeBucket.as)
    assert.deepEqual(daily.groupBy, [chart.xField])
    const metric = daily.aggregates?.find(a => a.as === chart.yField)
    assert.ok(metric && metric.field === "id" && ["count", "countDistinct"].includes(metric.fn))
    assert.ok(!daily.filters.length && !daily.having?.length)
}

async function exercise(page: Page, origin: string, password: string, traces: boolean) {
    step = "隔离服务登录"
    page.setDefaultTimeout(25_000)
    const login = await page.request.post(origin + "/api/auth/login", {
        headers: { origin, "x-shuriva-request": "1" }, data: { username: "acceptance", password },
    })
    assert.ok(login.ok())
    const button = (name: string) => page.getByRole("button", { name, exact: true }).first()
    const failures: number[] = []
    page.on("response", response => {
        if (response.url().endsWith("/query") && !response.ok()) failures.push(response.status())
    })
    await page.route("**/*", route => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        if (route.request().method() === "GET") return route.continue()
        const { pathname } = url
        if (route.request().method() === "POST" && (/^\/api\/assistant\/turns$/.test(pathname) ||
            /^\/api\/workspaces(?:\/preview|\/[a-f0-9-]{36}\/query)?$/.test(pathname))) return route.continue()
        if (route.request().method() === "PUT" && /^\/api\/workspaces\/[a-f0-9-]{36}$/.test(pathname)) return route.continue()
        return route.abort()
    })
    await page.goto(origin + "/community?workspace=new")
    await button("选择数据源").click()
    await page.getByLabel("选择 九头虫").check()
    await button("确认选择").click()
    if (traces) return exerciseTrace(page, origin, value => { step = value })
    const turn = dialogue(page, origin)
    await turn("先看看用户表有哪些能用的字段，只说明结构。")
    const initial = await turn("把这里的用户列出来，表格只放用户编号和注册时间，按最新注册的排在前面。")
    assert.ok(initial)
    step = "用户表格和真实查询"
    const original = initial.components.find(item => item.type === "table")
    assert.ok(original?.type === "table")
    const listQuery = initial.queries.find(q => q.id === original.queryId)
    assert.ok(listQuery)
    assert.deepEqual(listQuery.fields.toSorted(), fields.toSorted())
    assert.deepEqual(listQuery.orderBy, { field: "createdAt", direction: "desc" })
    assert.ok(!listQuery.filters.length && !listQuery.aggregates)
    const region = page.getByRole("region", { name: original.title, exact: true })
    await region.getByRole("cell").first().waitFor()
    const saved = await turn("保留这份名单，再在它上方放一张折线图，按注册日期逐天统计新注册用户数。")
    assert.ok(saved)
    step = "折线图和自动保存"
    const chart = saved.components.find(item => item.type === "chart")
    assert.ok(chart?.type === "chart" && chart.chartType === "line")
    step = "核对折线图位置、分组字段和人数口径"
    assertDailyTrend(saved, chart.id, original.id)
    assert.deepEqual(saved.components.find(c => c.id === original.id), original)
    assert.deepEqual(saved.queries.find(q => q.id === original.queryId), listQuery)
    await page.waitForURL(/workspace=(?!new)[a-f0-9-]{36}/)
    const id = new URL(page.url()).searchParams.get("workspace")
    const url = origin + "/api/workspaces/" + id
    async function update(text: string) {
        const committed = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT", { timeout: 210_000 })
        void committed.catch(() => {})
        const doc = await turn(text)
        assert.ok(doc)
        step = "保存增量编辑"
        const response = await committed
        assert.ok(response.ok())
        const result = workspaceResponseSchema.parse(await response.json())
        step = "核对原列表绑定"
        assert.deepEqual(result.document.components.find(c => c.id === original!.id), original)
        assert.deepEqual(result.document.queries.find(q => q.id === original!.queryId), listQuery)
        assertDailyTrend(result.document, chart!.id, original!.id)
        return result.document
    }
    const withDetail = await update("点折线图的某一天，右边抽屉里单独打开当天注册的用户表，列出编号和注册时间，底下的名单不要动。")
    assert.ok(withDetail.components.some(c => c.type === "table" && c.subview?.ownerId === chart.id))
    const latest = await update("刚加的抽屉里，用户编号这列的表头改叫「账号标识」，注册时间改叫「入驻时刻」。原来的名单照旧。")
    await verifySubview(page, latest, chart.id, region)
    assert.deepEqual(failures, [])
}

async function verifySubview(page: Page, doc: WorkspaceDocument, ownerId: string, list: ReturnType<Page["getByRole"]>) {
    step = "点击折线图核对抽屉和原列表"
    const child = doc.components.find(c => c.type === "table" && c.subview?.ownerId === ownerId)
    assert.ok(child?.type === "table" && child.subview?.mode === "drawer")
    const selected = list.getByLabel("选择第 1 行", { exact: true })
    await selected.check()
    const firstRow = await list.getByRole("row").nth(1).innerText()
    // Long series hide persistent dots. Hover the curve to render the active point.
    const curve = page.locator(".recharts-line-curve").first()
    await curve.scrollIntoViewIfNeeded()
    const position = await curve.evaluate((node: SVGPathElement) => {
        const point = node.getPointAtLength(node.getTotalLength() * 0.35).matrixTransform(node.getScreenCTM()!)
        return { x: point.x, y: point.y }
    })
    await page.mouse.move(position.x, position.y)
    const box = await page.locator(".recharts-active-dot circle").first().boundingBox()
    assert.ok(box)
    const read = page.waitForResponse(r => r.url().endsWith("/query") &&
        r.request().headers()["x-shuriva-page-info"] !== "total" && r.request().postDataJSON()?.componentId === child.id)
    void read.catch(() => {})
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    const response = await read
    step = "抽屉查询条件和返回日期"
    const link = response.request().postDataJSON().params.link
    assert.equal(link.componentId, ownerId)
    assert.equal(link.chart?.unit ?? "day", "day")
    assert.match(link.value, /^\d{4}-\d{2}-\d{2}$/)
    const { rows } = workspaceQueryPageSchema.parse(await response.json())
    assert.ok(rows.length && rows.every(row => {
        const date = new Date(String(row.createdAt))
        const localDay = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-")
        return localDay === link.value
    }))
    step = "抽屉表头和主列表状态"
    const drawer = page.getByRole("dialog")
    await drawer.getByRole("cell").first().waitFor()
    const labels = await drawer.locator("thead th").allTextContents()
    assert.ok(labels.some(label => label.includes("账号标识")) && labels.some(label => label.includes("入驻时刻")))
    await page.keyboard.press("Escape")
    await drawer.waitFor({ state: "hidden" })
    assert.equal(firstRow, await list.getByRole("row").nth(1).innerText())
    assert.ok(await selected.isChecked())
    console.log("真实列表、折线图、当日明细与表头通过，主列表绑定、首行和选中状态保留")
}

async function run() {
    const [, , flag, path] = process.argv
    assert.ok((flag === "--live" || flag === "--preflight" || flag === "--trace") && path)
    const parent = realpathSync(tmpdir())
    const directory = mkdtempSync(join(parent, "shuriva-connected-"))
    try {
        const scratch = createStorage(directory)
        try {
            await prepare(resolve(path), scratch, flag === "--trace")
            if (flag === "--preflight") return
            const password = randomUUID()
            await new AdminAccountChange(new AuthStore(scratch.db), false).save("acceptance", password)
            const app = await createApp(scratch, { serveStatic: true })
            try {
                const origin = await app.listen({ host: "127.0.0.1", port: 0 })
                const browser = await chromium.launch({ channel: "chrome" })
                try { await exercise(await browser.newPage({ viewport: { width: 1440, height: 900 } }), origin, password, flag === "--trace") }
                finally { await browser.close() }
            } finally { await app.close() }
        } finally { scratch.close() }
    } finally {
        assert.ok(dirname(realpathSync(directory)) === parent && basename(directory).startsWith("shuriva-connected-"))
        rmSync(directory, { recursive: true, force: true })
    }
}

run().catch(() => {
    console.error("验收未通过，阶段", step)
    process.exitCode = 1
})
