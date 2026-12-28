import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

async function fits(matrix, section) {
    const dimensions = await matrix.evaluate(table => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
        content: document.querySelector("main")?.scrollWidth,
        available: document.querySelector("main")?.clientWidth,
        centers: Array.from(table.rows, row => Array.from(row.querySelectorAll('input[type="checkbox"]'), input => {
            const { x, y, width, height } = input.getBoundingClientRect()
            return { x: x + width / 2, y: y + height / 2 }
        })),
    }))
    assert.ok(dimensions.document <= dimensions.viewport + 1 && dimensions.content <= dimensions.available + 1,
        section + " should scroll only inside the field grid " + JSON.stringify(dimensions))
    const [header, ...rows] = dimensions.centers
    assert.ok(rows.length > 0)
    for (const row of dimensions.centers) {
        assert.equal(row.length, 2)
        assert.ok(Math.abs(row[0].y - row[1].y) <= 1, section + " checkbox heights " + JSON.stringify(row))
        assert.ok(row.every((point, index) => Math.abs(point.x - header[index].x) <= 1),
            section + " checkbox columns " + JSON.stringify({ header, row }))
    }
}

export default async function sourcePolicy(initial, origin) {
    const context = await initial.context().browser().newContext({ viewport: { width: 1280, height: 720 } })
    try {
        await verify(await context.newPage(), origin)
    } finally {
        await context.close()
    }
}

async function verify(page, origin) {
    page.setDefaultTimeout(12_000)
    const { cell, errors, writes } = await openTable(page, origin)
    const manager = await page.context().newPage()
    manager.setDefaultTimeout(12_000)
    manager.on("pageerror", error => errors.push(error.message))
    const profiles = []
    manager.on("request", request => {
        if (request.url().endsWith("/profile")) profiles.push(request.postDataJSON())
    })
    const action = name => manager.getByRole("button", { name, exact: true })
    const check = name => manager.getByRole("checkbox", { name, exact: true })
    const matrix = manager.getByRole("table", { name: "字段权限" })
    async function expand(name) {
        const tab = manager.getByRole("tab", { name, exact: true })
        await tab.click()
        assert.equal(await tab.getAttribute("aria-selected"), "true")
        assert.equal(await manager.getByRole("tabpanel").count(), 1)
    }
    async function manage() {
        await manager.goto(origin + "/community")
        await action("数据源").click()
        await manager.locator("li").filter({ hasText: "验收测试库" }).getByRole("button", { name: "查看结构" }).click()
        await manager.locator("main aside").getByRole("button", { name: /^records/ }).click()
        await expand("权限与分析")
        await matrix.waitFor()
    }
    async function save() {
        const [response] = await Promise.all([
            manager.waitForResponse(r => r.request().method() === "PUT" && r.url().endsWith("/metadata")),
            action("保存更改").click(),
        ])
        assert.equal(response.status(), 200, await response.text())
        await manager.getByText("有未保存的修改", { exact: true }).waitFor({ state: "hidden" })
        return response.json()
    }

    await manage()
    await fits(matrix, "desktop permissions")
    assert.equal(await manager.getByRole("table", { name: "字段结构" }).count(), 0)
    assert.equal(await manager.getByText(/脱敏|仅统计|行范围/).count(), 0)
    assert.ok(!(await check("name AI 取值").isChecked()))
    await check("name AI 取值").check()
    const preferences = await save()
    assert.equal(preferences.access.version, 3)
    assert.equal(preferences.access.tables.find(t => t.name === "records").columns.find(c => c.name === "name").allowAiValues, true)
    await page.reload()
    await cell("Alpha").waitFor()
    await manage()
    assert.ok(await check("name 允许读取").isChecked())
    assert.ok(await check("name AI 取值").isChecked())
    await action("字段分析").click()
    assert.deepEqual(profiles, [])
    const field = manager.getByRole("combobox", { name: "分析字段" })
    await field.selectOption("status")
    const [analysis] = await Promise.all([
        manager.waitForResponse(r => r.url().endsWith("/profile")),
        action("分析字段").click(),
    ])
    assert.equal(analysis.status(), 200, await analysis.text())
    const stats = await analysis.json()
    assert.equal(stats.sampled, 3)
    assert.equal(stats.distinct, 2)
    assert.deepEqual(stats.candidates, ["new"])
    assert.deepEqual(profiles, [{ table: "records", field: "status" }])
    const candidate = manager.getByText(/候选值 new/)
    await candidate.waitFor()
    await manager.setViewportSize({ width: 390, height: 740 })
    await fits(matrix, "mobile permissions")
    await manager.setViewportSize({ width: 1280, height: 720 })
    await check("name 允许读取").uncheck()
    assert.ok(await check("name AI 取值").isDisabled())
    await save()
    const refreshed = page.waitForResponse(response => response.url().endsWith("/query"))
    await page.reload()
    assert.ok([400, 403, 409].includes((await refreshed).status()))
    assert.equal(await cell("Alpha").count(), 0)
    assert.deepEqual(errors, [])
    assert.deepEqual(writes, [])
}
