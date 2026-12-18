import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

async function checkLayout(main, width, columns) {
    await main.page().setViewportSize({ width, height: 768 })
    const list = main.getByRole("list", { name: "工作台列表" })
    const layout = await list.evaluate(element => {
        const cards = [...element.children]
        return {
            columns: cards.filter(card => card.offsetTop === cards[0].offsetTop).length,
            overflow: document.documentElement.scrollWidth > innerWidth + 1 || cards.some(card => card.scrollWidth > card.clientWidth + 1),
        }
    })
    assert.deepEqual(layout, { columns, overflow: false }, "catalog width " + width)
    const create = main.getByRole("button", { name: "创建工作台", exact: true })
    const [color, aligned] = await create.evaluate(el => {
        const title = el.closest("header").querySelector("h1").getBoundingClientRect()
        return [getComputedStyle(el).color, el.getBoundingClientRect().top < title.bottom]
    })
    assert.equal(color, "rgb(255, 255, 255)", "primary action retains its light text on the navy background")
    assert.ok(aligned, "create action and heading stay on the same line")
}

export default async function catalog(page, origin) {
    page.setDefaultTimeout(12_000)
    const headers = { origin, "x-shuriva-request": "1" }
    assert.ok((await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })).ok())
    const updatedAt = new Date().toISOString()
    const sources = ["主要来源", "第二个数据源".repeat(18)].map(name => ({ name, id: randomUUID(), engine: "sqlite", createdAt: updatedAt }))
    const group = "运营".repeat(30)
    const entries = Array.from({ length: 41 }, (_, index) => ({
        id: randomUUID(), revision: 1, organizationRevision: 0, updatedAt,
        title: index ? "记录 " + index : "分析看板".repeat(30), description: index ? "" : "long-description".repeat(20),
        group: index ? "分析" : group, favorite: false, componentCount: index ? 1 : 4, unavailable: index === 1,
        datasourceIds: index ? [sources[0].id] : sources.map(source => source.id),
    }))
    const main = page.getByRole("main")
    const button = name => main.getByRole("button", { name, exact: true })
    const cards = main.getByRole("list", { name: "工作台列表" }).getByRole("listitem")
    let fail = true
    const release = Promise.withResolvers()
    await page.route(origin + "/api/datasources", route => route.fulfill({ json: sources }))
    await page.route(origin + "/api/workspaces", async route => {
        await release.promise
        await route.fulfill(fail ? { status: 503, json: { error: "不可用" } } : { json: entries })
    })
    await page.goto(origin)
    try { await main.getByText("正在读取工作台…").waitFor() } finally { release.resolve() }
    await main.getByText("工作台加载失败。").waitFor()
    fail = false
    await button("重试").click()
    await cards.first().getByText(sources[1].name).waitFor()
    assert.equal(await cards.count(), 40)
    assert.ok(await button("记录 1").isDisabled())
    await cards.nth(1).getByText("此工作台的保存格式暂时无法读取。").waitFor()
    for (const [width, columns] of [[1366, 3], [1800, 4], [820, 2], [375, 1], [320, 1]]) {
        await checkLayout(main, width, columns)
    }
    await button("下一页").click()
    await button("记录 40").waitFor()
    assert.equal(await cards.count(), 1)
    assert.ok(await button("下一页").isDisabled())
    await button("上一页").click()
    assert.ok((await cards.first().boundingBox()).y >= 0)
    await main.getByLabel("按分组筛选").selectOption({ label: group })
    await main.getByLabel("按数据源筛选").selectOption(sources[1].id)
    assert.equal(await cards.count(), 1)
    const search = main.getByLabel("搜索工作台")
    await search.fill("不存在")
    await button("清空搜索").click()
    assert.ok(await search.evaluate(el => document.activeElement === el))
    assert.equal(await cards.count(), 1)
    await search.fill("不存在")
    await button("清空筛选").click()
    assert.equal(await cards.count(), 40)
    await button("已收藏").click()
    await main.getByText("还没有收藏的工作台").waitFor()
    assert.equal(await search.count(), 0)
}
