import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"
import { grantFixture } from "./fixtures/browser-access.js"

async function workspace(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    async function post(path, data) {
        const response = await page.request.post(origin + "/api/" + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("auth/login", { username: "admin", password: "shuriva" })
    const info = await (await page.request.get(origin + "/test-info")).json()
    assert.ok(info.path, "Expected the disposable SQLite browser fixture")
    const path = info.path + "." + randomUUID() + ".sqlite"
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, tier TEXT, state TEXT, days INTEGER, spent INTEGER,
                progress INTEGER, expires TEXT, contact TEXT, internal TEXT);
            INSERT INTO members VALUES
                (1,'张三','黄金会员','renew',3,12800,86,'2026-12-30','original-contact','omitted-note'),
                (2,'李四','普通会员','active',30,400,10,'2027-01-26','公开联系','second-note'),
                (3,'王五','普通会员','active',40,800,20,'2027-02-05','可联系','third-note');
            CREATE TABLE inventory (id INTEGER PRIMARY KEY, item TEXT, sku TEXT, state TEXT, available INTEGER,
                minimum INTEGER, incoming INTEGER, warehouse TEXT, shelf TEXT);
            INSERT INTO inventory VALUES
                (1,'无线蓝牙耳机','SKU-10086','库存不足',12,50,30,'深圳仓','A-15'),
                (2,'蓝牙音箱','SKU-10087','充足',100,50,0,'上海仓','B-44');
        `)
    } finally { db.close() }
    const source = await post("datasources", { name: "业务视图", engine: "sqlite", config: { path } })
    await grantFixture(page, origin, source.id)
    const query = (table, fields) => ({
        id: table, datasourceId: source.id, table, fields, identity: "id", operation: { id: "data.query", version: 2 },
        sql: "SELECT " + fields.join(", ") + " FROM " + table + " ORDER BY id", limit: 2,
    })
    const members = {
        type: "table", id: "members", queryId: "members", title: "会员续费", layout: { width: "full" },
        recordView: {
            kind: "cards", titleField: "name", subtitleField: "tier", statusField: "state", emphasis: ["days", "spent"],
            sections: [{ title: "续费安排", columns: 2, fields: ["progress", "expires"] },
                { title: "联系信息", columns: 1, fields: ["contact"] }],
        },
        form: { keyField: "id", operations: ["update"], updateEntry: "row", fields: [{ field: "internal" }] },
        columns: [
            { field: "name", label: "会员" }, { field: "tier", label: "等级" },
            { field: "state", label: "状态", format: "badge", dictionary: [{ value: "renew", label: "即将到期", color: "orange" }] },
            { field: "days", label: "剩余天数", rules: [{ when: [{ operator: "lt", value: 7 }], color: "orange", icon: "alert" }] },
            { field: "spent", label: "累计消费", format: "currency", currency: "CNY", rules: [
                { when: [{ field: "internal", operator: "eq", value: "omitted-note" }], color: "purple", icon: "alert" },
                { when: [{ field: "contact", operator: "eq", value: "original-contact" }], color: "blue", icon: "alert" },
            ] },
            { field: "progress", label: "会员进度", format: "progress" }, { field: "expires", label: "到期日", format: "date" },
            { field: "contact", label: "联系方式", displayPlan: { version: 1, rules: [{
                id: randomUUID(), when: { op: "text.eq", input: { op: "cell" }, expected: "original-contact" },
                then: { op: "literal", value: "已替换" },
            }] } },
        ],
    }
    const inventory = {
        type: "table", id: "inventory", queryId: "inventory", title: "库存风险", layout: { width: "full" },
        recordView: { kind: "list", titleField: "item", subtitleField: "sku", statusField: "state", emphasis: ["available", "minimum", "incoming"] },
        columns: [
            { field: "id", hidden: true },
            { field: "available", label: "现有", rules: [{ when: [{ operator: "lt", compareField: "minimum" }], color: "red", icon: "alert", scope: "row" }] },
            { field: "minimum", label: "安全库存" }, { field: "incoming", label: "在途" },
            { field: "warehouse", label: "仓库", group: "仓储位置", order: 8 },
            { field: "shelf", label: "货架", group: "仓储位置", order: 7 },
        ],
    }
    return post("workspaces", {
        version: 2, title: "业务视图验收", components: [members, inventory], queries: [
            query("members", ["id", "name", "tier", "state", "days", "spent", "progress", "expires", "contact", "internal"]),
            query("inventory", ["id", "item", "sku", "state", "available", "minimum", "incoming", "warehouse", "shelf"]),
        ],
    })
}

const button = (target, name) => target.getByRole("button", { name, exact: true })

async function checkProjection(page, members) {
    await members.getByRole("checkbox", { name: "选择第 1 行" }).click()
    await button(members, "复制所选").click()
    await members.getByText("已复制 1 行及表头").waitFor()
    assert.equal(await page.evaluate(() => window.copied),
        "会员\t等级\t状态\t剩余天数\t累计消费\t会员进度\t到期日\t联系方式\n张三\t黄金会员\t即将到期\t3\t¥12,800.00\t86%\t2026-12-30\t已替换")
    await button(members, "导出数据").click()
    const dialog = page.getByRole("dialog", { name: /导出数据/ })
    await dialog.getByLabel("导出范围").waitFor()
    assert.equal(await dialog.getByRole("checkbox", { checked: true }).count(), 7)
    for (const field of ["internal", "id", "联系方式 (contact)"]) {
        assert.equal(await dialog.getByRole("checkbox", { name: field, exact: true }).isChecked(), false)
    }
    await button(dialog, "取消").click()
    await dialog.waitFor({ state: "hidden" })
    await button(members, "清空选择").click()
    await button(members, "切换为表格").click()
    await members.getByRole("cell", { name: "omitted-note" }).waitFor()
    assert.ok(await button(members, "编辑此条记录").first().isEnabled())
    await button(members, "返回业务视图").click()
    await members.getByText("张三", { exact: true }).waitFor()
    assert.ok(await button(members, "编辑此条记录").first().isDisabled())
    for (const hide of [true, false]) {
        await button(members, "列设置").click()
        const settings = page.getByRole("dialog", { name: "列设置" })
        await settings.getByRole("checkbox", { name: "显示列 到期日" }).click()
        await button(settings, "完成").click()
        await settings.waitFor({ state: "hidden" })
        if (hide) {
            await members.getByText(/展示所需的列已隐藏/).waitFor()
            assert.equal(await members.locator("article").count(), 0)
            assert.ok(await button(members, "导出数据").isDisabled())
        } else await members.getByText("张三", { exact: true }).waitFor()
    }
}

export default async function recordCards(page, origin) {
    page.setDefaultTimeout(10_000)
    const saved = await workspace(page, origin)
    const reads = [], errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (request.url().endsWith("/query") && request.headers()["x-shuriva-page-info"] === "1") reads.push(request.postDataJSON().componentId)
    })
    await page.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(text) { window.copied = text } } })
    })
    await page.setViewportSize({ width: 1600, height: 1000 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    const members = page.getByRole("region", { name: "会员续费", exact: true })
    const inventory = page.getByRole("region", { name: "库存风险", exact: true })
    const card = members.locator("article").first()
    const item = inventory.locator("article").first()
    await card.getByText("张三", { exact: true }).waitFor()
    if (await button(page, "收起 AI").isVisible()) await button(page, "收起 AI").click()
    await item.getByText("无线蓝牙耳机").waitFor()
    assert.deepEqual([...reads].sort(), ["inventory", "members"])
    assert.equal(await card.locator("[data-slot=badge]").innerText(), "即将到期")
    assert.equal(await card.getByRole("progressbar").getAttribute("value"), "86")
    assert.equal(await card.locator("time").innerText(), "2026-12-30")
    assert.equal(await card.locator("dd svg").count(), 1)
    assert.match(await card.innerText(), /黄金会员.*剩余天数.*¥12,800.00.*续费安排.*联系信息.*已替换/s)
    assert.doesNotMatch(await card.evaluate(node => node.outerHTML), /original-contact|omitted-note|bg-purple-100|bg-blue-100/)
    assert.ok(await button(card, "编辑此条记录").isDisabled())
    assert.match(await item.innerText(), /SKU-10086.*库存不足.*安全库存.*在途.*仓储位置.*货架.*仓库/s)
    assert.equal(await item.locator("dd svg").count(), 1)
    assert.equal(await inventory.locator("article").nth(1).locator("dd svg").count(), 0)
    assert.equal(await item.locator("header").evaluate(node => getComputedStyle(node.parentElement).flexDirection), "row")
    await checkProjection(page, members)
    assert.equal(reads.length, 2)
    await page.setViewportSize({ width: 390, height: 820 })
    assert.equal(await item.locator("header").evaluate(node => getComputedStyle(node.parentElement).flexDirection), "column")
    for (const article of [card, item]) {
        assert.ok(await article.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    }
    await button(members, "下一页").click()
    await card.getByText("王五").waitFor()
    assert.equal(reads.length, 3)
    assert.deepEqual(errors, [])
}
