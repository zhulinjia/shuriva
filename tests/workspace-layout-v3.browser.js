import assert from "node:assert/strict"

const cards = ["一", "二", "三", "四", "五"].map((name, index) => ({ id: "card" + index, title: "指标" + name }))
const side = [{ id: "upper", title: "右上" }, { id: "lower", title: "右下" }]
const leaf = componentId => ({ type: "component", componentId })

async function prepare(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    return post("/api/workspaces", {
        version: 3, title: "嵌套布局",
        queries: [{ id: "q", datasourceId: source.id, table: "records", fields: ["id", "name"], identity: "id",
            operation: { id: "data.query", version: 2 }, sql: "SELECT id, name FROM records ORDER BY id" }],
        components: [
            { id: "list", type: "table", title: "记录表", queryId: "q" },
            ...[...side, ...cards].map(item => ({ ...item, type: "count", queryId: "q" })),
        ],
        layout: { type: "container", id: "root", direction: "vertical", children: [
            { type: "container", id: "split", direction: "horizontal", gap: 19, children: [
                { ...leaf("list"), weight: 68, basis: 480 },
                { type: "container", id: "side", direction: "vertical", gap: 11, weight: 32, basis: 230,
                    children: side.map(item => leaf(item.id)) },
            ] },
            { type: "container", id: "strip", direction: "horizontal", gap: 13,
                children: cards.map(item => leaf(item.id)) },
        ] },
    })
}

async function declineLayout(page, origin) {
    await page.route(origin + "/api/assistant/turns", route => {
        const { requestId, editor } = route.request().postDataJSON()
        editor.document.layout.children[0].children.reverse()
        return route.fulfill({ json: {
            requestId, traceId: crypto.randomUUID(),
            feedback: { action: "none", reviewEdit: true, notices: [] },
            blocks: [{ kind: "draft", mode: "edit", document: editor.document }],
        } })
    }, { times: 1 })
    await page.getByLabel("描述工作台需求", { exact: true }).fill("把右侧两张卡放到记录表左边")
    await page.getByRole("button", { name: "发送", exact: true }).click()
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    const preview = review.getByRole("region", { name: "布局示意" })
    const upper = preview.getByText("右上", { exact: true })
    await upper.scrollIntoViewIfNeeded()
    const card = await upper.boundingBox()
    const table = await preview.getByText("记录表", { exact: true }).boundingBox()
    assert.ok(card.x + card.width < table.x && Math.abs(card.y - table.y) < 1)
    assert.doesNotMatch(await preview.innerText(), /Alpha|Beta|Gamma/)
    await review.getByRole("button", { name: "保留当前草稿" }).click()
    await review.waitFor({ state: "hidden" })
}

async function restoreClosedPanel(page, origin, url) {
    const { document, revision } = await (await page.request.get(url)).json()
    const enclose = async (revision, mode, title) => {
        const panel = { type: "panel", id: "all", mode, title, children: [document.layout] }
        const layout = { type: "container", direction: "vertical", id: "page", children: [panel] }
        const result = await page.request.put(url, {
            headers: { origin, "x-shuriva-request": "1" }, data: { revision, document: { ...document, layout } },
        })
        assert.ok(result.ok())
        return result.json()
    }
    const prior = await enclose(revision, "dialog", "打开弹窗")
    const current = await enclose(prior.revision, "drawer", "打开侧栏")
    const reads = []
    page.on("request", request => {
        if ([url + "/query", url + "/versions/query", origin + "/api/workspaces/preview"].includes(request.url())) {
            reads.push(request.postDataJSON().componentId)
        }
    })
    await page.reload()
    await page.getByRole("button", { name: "打开侧栏" }).waitFor()
    await page.getByRole("button", { name: "版本历史" }).click()
    const history = page.getByRole("dialog", { name: "版本历史" })
    await history.getByRole("button", { name: "打开侧栏" }).waitFor()
    await history.getByRole("button", { name: "查看版本 " + prior.revision, exact: true }).click()
    await history.getByRole("button", { name: "打开弹窗" }).waitFor()
    const restoring = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
    await history.getByRole("button", { name: "恢复此版本" }).click()
    const result = await restoring
    assert.ok(result.ok())
    assert.deepEqual(result.request().postDataJSON(), { history: "restore", revision: current.revision, targetRevision: prior.revision })
    const restored = await result.json()
    assert.equal(restored.revision, current.revision + 1)
    assert.deepEqual(restored.document, prior.document)
    await history.waitFor({ state: "hidden" })
    const open = page.getByRole("button", { name: "打开弹窗", exact: true })
    await open.waitFor()
    assert.deepEqual(reads, [], "Restoring a closed panel must not require any business data to be read")
    await open.click()
    await page.getByRole("dialog", { name: "打开弹窗" }).getByRole("cell", { name: "Alpha" }).waitFor()
    assert.ok(reads.includes("list"))
}

export default async function workspaceLayout(page, origin) {
    const saved = await prepare(page, origin)
    const url = origin + "/api/workspaces/" + saved.id
    const button = name => page.getByRole("button", { name, exact: true })
    const region = name => page.getByRole("region", { name, exact: true })
    const grid = id => page.locator('[data-workspace-grid-scope="' + id + '"]')
    const errors = []
    let reads = 0
    let writes = 0
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url() === url + "/query") reads++
        if (request.url() === url && request.method() === "PUT") writes++
    })
    const ready = async () => {
        await region("记录表").getByRole("cell", { name: "Alpha" }).waitFor()
        await Promise.all([...side, ...cards].map(item => region(item.title).getByText("3", { exact: true }).waitFor()))
    }
    const boxes = items => Promise.all(items.map(item => region(item.title).boundingBox()))
    const desktop = { width: 1600, height: 960 }
    await page.setViewportSize(desktop)
    await page.goto(origin + "/community?workspace=" + saved.id)
    await ready()
    const initialReads = reads
    const table = await region("记录表").boundingBox()
    const [upper, lower] = await boxes(side)
    assert.ok(Math.abs(table.width - (table.width + upper.width) * 0.68) < 1)
    assert.ok(Math.abs(upper.x - table.x - table.width - 19) < 1 && Math.abs(table.y - upper.y) < 1)
    assert.ok(Math.abs(upper.x - lower.x) < 1 && Math.abs(lower.y - upper.y - upper.height - 11) < 1)
    const strip = await boxes(cards)
    assert.ok(strip.every((item, i) => Math.abs(item.y - strip[0].y) < 1 &&
        (!i || Math.abs(item.x - strip[i - 1].x - strip[i - 1].width - 13) < 1)))

    await page.setViewportSize({ width: 375, height: 740 })
    await grid("strip").locator(":scope > [data-layout-row]").nth(4).waitFor()
    const stacked = await boxes([{ title: "记录表" }, ...side, ...cards])
    assert.ok(stacked.every((item, i) => Math.abs(item.width - stacked[0].width) < 1 &&
        (!i || item.y >= stacked[i - 1].y + stacked[i - 1].height)))
    assert.ok(await page.locator(".workspace-split-canvas").evaluate(canvas =>
        canvas.scrollWidth <= canvas.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1))

    await page.setViewportSize(desktop)
    await button("展开 AI").click()
    await page.getByLabel("描述工作台需求", { exact: true }).fill("介绍当前工作台")
    // Use the actual card positions, independent of the grid's row markup and wrapping algorithm.
    const visible = await boxes(cards)
    const rows = []
    visible.forEach((rect, i) => {
        if (!i || Math.abs(rect.y - visible[i - 1].y) > 1) rows.push([])
        rows.at(-1).push(cards[i].id)
    })
    const width = await grid("root").evaluate(element => element.clientWidth)
    const height = await page.locator(".workspace-split-canvas").evaluate(element => element.clientHeight)
    assert.ok(width < strip.at(-1).x + strip.at(-1).width - strip[0].x)
    assert.equal(reads, initialReads, "Resizing and wrapping must preserve the mounted components")
    const turn = page.waitForResponse(origin + "/api/assistant/turns")
    await button("发送").click()
    const response = await turn
    assert.ok(response.ok())
    const { canvas, editor } = response.request().postDataJSON()
    assert.deepEqual(canvas, {
        width, height, assistantExpanded: true, localRevision: editor.localRevision,
        containers: [
            { id: "root", width, rows: [["split"], ["strip"]] },
            { id: "split", width, rows: [["list", "side"]] },
            { id: "side", width: await grid("side").evaluate(element => element.clientWidth), rows: [["upper"], ["lower"]] },
            { id: "strip", width, rows },
        ],
    })
    await page.getByText("这是记录查询工作台。").waitFor()
    const beforeReview = reads
    await declineLayout(page, origin)
    assert.equal(reads, beforeReview, "The layout preview must not execute data queries")
    await button("收起 AI").click()
    assert.equal(writes, 0)
    assert.deepEqual((await (await page.request.get(url)).json()).document, saved.document)
    assert.ok(Math.abs((await region("记录表").boundingBox()).x - table.x) < 1)

    const apply = async () => {
        const write = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT")
        await button("应用布局").click()
        const result = await write
        assert.ok(result.ok())
        const current = await result.json()
        await page.getByText("已自动保存", { exact: true }).waitFor()
        await page.reload()
        await ready()
        assert.deepEqual((await (await page.request.get(url)).json()).document, current.document)
        return current.document
    }
    await button("调整布局").click()
    // A single-child wrapper takes the item's width settings and must give them back when removed.
    await button("设置记录表布局").click()
    await button("新建分区并移入").click()
    await button("设置分区 2布局").click()
    assert.equal(await page.getByLabel("分区 2权重").inputValue(), "68")
    assert.equal(await page.getByLabel("分区 2期望宽度").inputValue(), "480")
    await button("解散分区").click()
    await button("设置记录表布局").click()
    assert.equal(await page.getByLabel("记录表权重").inputValue(), "68")
    assert.equal(await page.getByLabel("记录表期望宽度").inputValue(), "480")
    assert.ok(await button("应用布局").isDisabled())
    await button("设置记录表布局").click()
    await button("设置右上布局").click()
    await button("新建分区并移入").click()
    await button("设置右下布局").click()
    await page.getByLabel("右下所属区域").selectOption({ label: "位于分区 3" })
    const grouped = await apply()
    const expected = structuredClone(saved.document)
    const right = expected.layout.children[0].children[1]
    const nested = grouped.layout.children[0].children[1].children[0]
    right.children = [{ type: "container", id: nested.id, direction: "horizontal", children: right.children }]
    assert.deepEqual(grouped, expected)
    assert.ok(Math.abs((await region("记录表").boundingBox()).width - table.width) < 1)
    // An auto-sized nested row uses its own width even on a wide screen.
    await page.setViewportSize({ width: 1280, height: desktop.height })
    await grid(nested.id).locator(":scope > [data-layout-row]").nth(1).waitFor()
    const [above, below] = await boxes(side)
    assert.ok(Math.abs(above.x - below.x) < 1 && below.y > above.y + above.height)
    await page.setViewportSize({ width: 2240, height: desktop.height })
    await grid(nested.id).locator(":scope > [data-layout-row]").nth(1).waitFor({ state: "detached" })
    const [leftCard, rightCard] = await boxes(side)
    assert.ok(Math.abs(leftCard.y - rightCard.y) < 1 && rightCard.x > leftCard.x + leftCard.width)
    await page.setViewportSize(desktop)

    await button("调整布局").click()
    await button("设置分区 3布局").click()
    await button("解散分区").click()
    assert.deepEqual(await apply(), saved.document)
    const [top, bottom] = await boxes(side)
    assert.ok(Math.abs(top.x - bottom.x) < 1 && bottom.y > top.y + top.height)
    assert.equal(writes, 2)
    await restoreClosedPanel(page, origin, url)
    assert.equal(writes, 3)
    assert.deepEqual(errors, [])
}
