import assert from "node:assert/strict"
import { openTable } from "./fixtures/table-page.js"

async function fits(page, section) {
    const dimensions = await page.evaluate(() => ({
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
        content: document.querySelector("main")?.scrollWidth,
        available: document.querySelector("main")?.clientWidth,
    }))
    assert.ok(dimensions.document <= dimensions.viewport + 1 && dimensions.content <= dimensions.available + 1,
        section + " should scroll only inside the field grid " + JSON.stringify(dimensions))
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
    const { button, cell, checkbox, errors, writes } = await openTable(page, origin)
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
    const profile = check("允许字段分析")
    const settings = name => action(name + " 字段设置").click()
    const apply = () => action("应用").click()
    const defaults = check("name 默认显示")
    const scripts = check("name 脚本")
    const readable = check("name 可读")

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
    await fits(manager, "desktop permissions")
    assert.equal(await manager.getByRole("table", { name: "字段结构" }).count(), 0)
    assert.equal(await manager.getByRole("heading", { name: "records", exact: true }).count(), 1)
    await action("确认当前结构").click()
    await action("确认当前结构").waitFor({ state: "hidden" })
    await action("字段分析").click()
    assert.equal(await profile.isChecked(), false)
    const policyNotice = manager.getByRole("status").filter({ hasText: "首次设置权限后" })
    await profile.check()
    await policyNotice.waitFor()
    assert.deepEqual(profiles, [], "Enabling analysis must not sample data")
    await profile.uncheck()
    await policyNotice.waitFor({ state: "hidden" })
    await action("字段分析").click()
    const strategy = manager.getByRole("combobox", { name: "name 访问策略", exact: true })
    await strategy.selectOption("partial")
    assert.equal(await strategy.inputValue(), "partial", "Masking readable values is not a wider grant")
    await strategy.selectOption("full")
    assert.equal(await strategy.inputValue(), "full")
    await strategy.selectOption("partial")
    await manager.getByRole("dialog").getByText(/新增字段权限.*部分脱敏/).waitFor()
    await action("取消").click()
    assert.equal(await strategy.inputValue(), "full")
    await strategy.selectOption("inherit")
    await apply()
    assert.equal(await action("保存更改").count(), 0, "Reverting draft masks should not leave a new access policy")
    await settings("name")
    assert.ok(await defaults.isChecked() && await scripts.isChecked() && await readable.isChecked())
    await defaults.press("Space")
    await scripts.uncheck()
    await apply()
    await action("字段分析").click()
    await profile.check()
    const first = await save()
    const rule = first.access.tables.find(t => t.name === "records")
    const name = rule.columns.find(c => c.name === "name")
    assert.ok(rule.profile && name.defaultVisible === false && name.script === false && name.read !== false)
    await manage()
    await action("字段分析").click()
    assert.ok(await profile.isChecked())
    await settings("name")
    assert.ok(!(await defaults.isChecked()) && !(await scripts.isChecked()))
    await action("取消").click()
    assert.deepEqual(profiles, [], "Opting in and refreshing the schema must not fetch profile data")

    // A display preference may be reversed by the viewer. No extra model call or workspace save is needed.
    await page.reload()
    await cell("Beta").waitFor({ state: "hidden" })
    await cell("done").waitFor()
    assert.equal(await cell("Alpha").count(), 0)
    await button("列设置").click()
    const show = checkbox("显示列 name")
    assert.equal(await show.isChecked(), false)
    await show.click()
    await button("完成").click()
    await cell("Alpha").waitFor()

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
    await fits(manager, "mobile analysis")
    await settings("status")
    await check("status 聚合").uncheck()
    await check("status 筛选").uncheck()
    await check("status 排序").uncheck()
    await apply()
    const restricted = await save()
    const status = restricted.access.tables.find(t => t.name === "records").columns.find(c => c.name === "status")
    assert.ok(status.aggregate === false && status.filter === false && status.sort === false)
    await field.waitFor()
    assert.equal(await candidate.count(), 0, "Previous analysis must not return after restricting a column")
    assert.equal(await field.locator("option").filter({ hasText: /^status$/ }).count(), 0)
    await fits(manager, "mobile permissions")

    // The visible status column is still readable. It must not poison a search over other columns.
    await button("status").waitFor({ state: "hidden" })
    await cell("done").waitFor()
    assert.equal(await button("status").count(), 0)
    assert.ok(await button("name").isEnabled() && await button("id").isEnabled())
    const scope = page.getByLabel("搜索范围")
    assert.equal(await scope.inputValue(), "")
    assert.equal(await scope.locator('option[value="status"]').count(), 0)
    const search = page.getByRole("searchbox", { name: "搜索表格" })
    await search.fill("Alpha")
    const [results] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/query") && r.request().headers()["x-shuriva-page-info"] === "1"
            && r.request().postDataJSON().params?.table?.search?.value === "Alpha"),
        search.press("Enter"),
    ])
    assert.equal(results.status(), 200, await results.text())
    assert.deepEqual(results.request().postDataJSON().params.table.search.fields, ["id", "name"])
    await page.getByText("共 1 条", { exact: true }).waitFor()
    await cell("Alpha").waitFor()
    assert.equal(await cell("Beta").count(), 0)
    await button("清空搜索").click()
    await cell("Beta").waitFor()
    await button("id").click()
    const firstRow = page.locator("tbody tr").first()
    await firstRow.getByText("Gamma", { exact: true }).waitFor()
    await button("id").click()
    await firstRow.getByText("Alpha", { exact: true }).waitFor()

    await expand("业务规则")
    await manager.getByRole("combobox", { name: "适用字段" }).selectOption("status")
    await manager.getByRole("textbox", { name: "业务术语", exact: true }).fill("处理状态")
    const description = manager.getByRole("textbox", { name: "业务说明", exact: true })
    const dictionary = manager.getByRole("textbox", { name: "枚举字典", exact: true })
    await description.fill("当前处理进度")
    await expand("字段结构")
    await expand("业务规则")
    assert.equal(await description.inputValue(), "当前处理进度", "Switching tabs must preserve unsubmitted inputs")
    await dictionary.fill("new=待办\nnew=重复")
    await action("添加建议").click()
    await manager.getByRole("alert").filter({ hasText: "原值不能重复" }).waitFor()
    await dictionary.fill("new=待办\ndone=已完成")
    await action("添加建议").click()
    await action("确认规则").waitFor()
    await fits(manager, "mobile rules")
    const suggestion = await save()
    assert.equal(suggestion.semantics[0].status, "suggestion")
    await expand("业务规则")
    await action("确认规则").click()
    const confirmed = await save()
    assert.equal(confirmed.semantics[0].status, "confirmed")
    assert.deepEqual(confirmed.semantics[0].dictionary, [{ value: "new", label: "待办" }, { value: "done", label: "已完成" }])
    await expand("业务规则")
    await action("编辑规则").click()
    await description.fill("已修改的处理进度")
    await action("保存规则").click()
    const changed = await save()
    assert.equal(changed.semantics[0].status, "suggestion", "An edit must not retain confirmation")
    assert.equal(changed.semantics[0].description, "已修改的处理进度")
    await manager.setViewportSize({ width: 1280, height: 720 })
    await manage()
    await expand("业务规则")
    await manager.locator("summary").filter({ hasText: "规则历史" }).click()
    await action("恢复第 " + confirmed.revision + " 版到草稿").click()
    const restored = await save()
    assert.deepEqual(restored.semantics, [{ ...confirmed.semantics[0], status: "suggestion" }])
    assert.deepEqual(restored.access, restricted.access, "History restore must not revert permissions")

    await expand("权限与分析")
    await cell("Alpha").waitFor()
    await settings("name")
    await readable.uncheck()
    await apply()
    const second = await save()
    assert.equal(second.access.tables.find(t => t.name === "records").columns.find(c => c.name === "name").read, false)
    await cell("Alpha").waitFor({ state: "hidden" })
    const [denied] = await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/query") && r.request().method() === "POST"),
        page.reload(),
    ])
    assert.ok([400, 403, 409].includes(denied.status()))
    assert.doesNotMatch(await denied.text(), /Alpha|Beta|Gamma/)
    assert.equal(await cell("Alpha").count(), 0)
    const info = await (await manager.request.get(origin + "/test-info")).json()
    assert.equal(info.generationRequests, 0)
    assert.equal(info.unexpectedRequests, 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
}
