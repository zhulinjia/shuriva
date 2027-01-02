import { grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import Database from "better-sqlite3"

export const names = ["Atlas", "Birch", "Cedar", "Delta", "Ember", "Flora"]

// A separate SQLite file under the browser runner's disposable directory. Includes an orphan,
// a cycle, repeated dates, and several records for the same pivot cell.
function seed(path) {
    const db = new Database(path)
    try {
        db.exec(`
            CREATE TABLE tasks (id INTEGER PRIMARY KEY, name TEXT, parent_id INTEGER, planned DATE,
                team TEXT, stage TEXT, amount INTEGER, note TEXT, internal TEXT);
            INSERT INTO tasks VALUES
                (1, 'Atlas', NULL, '2026-06-03', 'North', 'Open', 11, 'hidden-note-1', 'unselected-1'),
                (2, 'Birch', 1, '2026-06-01', 'South', 'Done', 23, 'hidden-note-2', 'unselected-2'),
                (3, 'Cedar', 404, '2026-06-02', 'South', 'Open', 31, 'hidden-note-3', 'unselected-3'),
                (4, 'Delta', 5, '2026-06-01', 'North', 'Done', 42, 'hidden-note-4', 'unselected-4'),
                (5, 'Ember', 4, '2026-06-03', 'North', 'Open', 58, 'hidden-note-5', 'unselected-5'),
                (6, 'Flora', 1, '2026-06-02', 'South', 'Done', 75, 'hidden-note-6', 'unselected-6');
        `)
    } finally { db.close() }
}

export async function openRecordViews(page, origin, views, invalid, pivots = {}) {
    page.setDefaultTimeout(10_000)
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const info = await (await page.request.get(origin + "/test-info")).json()
    assert.ok(info.path, "A disposable browser fixture is required")
    const path = info.path + "." + randomUUID() + ".sqlite"
    seed(path)
    const source = await post("/api/datasources", { name: "任务视图", engine: "sqlite", config: { path } })
    await grantFixture(page, origin, source.id)
    const base = { operation: { id: "data.query", version: 2 }, datasourceId: source.id, table: "tasks" }
    const rows = {
        ...base, id: "rows", fields: ["id", "name", "parent_id", "planned", "team", "stage", "amount", "note"],
        sql: "SELECT id, name, parent_id, planned, team, stage, amount, note FROM tasks ORDER BY id", identity: "id",
    }
    const component = (id, recordView) => ({
        id, type: "table", title: id, recordView,
        queryId: rows.id, columns: [{ field: "note", hidden: true }],
    })
    const document = { version: 3, title: "任务记录" }
    for (const view of invalid) {
        const data = { ...document, queries: [rows], components: [component("invalid", view)] }
        const rejected = await page.request.post(origin + "/api/workspaces", { headers, data })
        assert.equal(rejected.status(), 400, "Unexpected validation result for " + JSON.stringify(view))
    }
    const queries = [rows]
    const components = Object.entries(views).map(([id, view]) => {
        if (!pivots[id]) return component(id, view)
        const { query, columns } = pivots[id]
        const queryId = id + "Groups"
        queries.push({ ...base, id: queryId, ...query })
        return { id, type: "table", title: id, recordView: view, queryId, columns }
    })
    const saved = await post("/api/workspaces", { ...document, queries, components })
    const errors = []
    const writes = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => {
        if (["PUT", "PATCH", "DELETE"].includes(request.method()) ||
            request.method() === "POST" && /\/api\/(database\/|assistant\/|workspaces$)/.test(request.url())) {
            writes.push(request.url())
        }
    })
    await page.setViewportSize({ width: 1440, height: 960 })
    await page.goto(origin + "/community?workspace=" + saved.id)
    const region = id => page.getByRole("region", { name: id, exact: true })
    const view = id => region(id).locator("[data-record-view=" + views[id].kind + "]")
    async function read(id) {
        const current = view(id)
        await current.waitFor()
        assert.doesNotMatch(await current.textContent(), /hidden-note-|unselected-/)
        return current.innerText()
    }
    async function table(id, value = "Atlas") {
        const area = region(id)
        await area.getByRole("button", { name: "切换为表格", exact: true }).click()
        await view(id).waitFor({ state: "hidden" })
        await area.getByRole("cell", { name: value, exact: true }).first().waitFor()
        assert.doesNotMatch(await area.textContent(), /hidden-note-|unselected-/)
    }
    async function checkSelectionReset(id) {
        const area = region(id)
        const first = area.getByRole("checkbox", { name: "选择第 1 行", exact: true })
        const clear = area.getByRole("button", { name: "清空选择", exact: true })
        await first.click()
        await clear.waitFor()
        assert.equal(await first.isChecked(), true)
        await area.getByRole("button", { name: "返回业务视图", exact: true }).click()
        await read(id)
        assert.equal(await area.getByRole("checkbox", { name: /^选择第 \d+ 行$|^选择本页全部行$/ }).count(), 0)
        assert.equal(await clear.count(), 0)
        assert.equal(await area.getByText(/本页已选/).count(), 0)
        await table(id)
        assert.equal(await first.isChecked(), false)
        assert.equal(await clear.count(), 0)
    }
    async function hidden(id) {
        await region(id).getByText(/展示所需的列已隐藏/).waitFor()
        assert.doesNotMatch(await region(id).textContent(), /hidden-note-|unselected-/)
        assert.equal(await view(id).count(), 0)
    }
    async function finish() {
        const response = await page.request.get(origin + "/api/workspaces/" + saved.id)
        assert.ok(response.ok(), await response.text())
        assert.equal((await response.json()).revision, saved.revision)
        assert.deepEqual(writes, [])
        assert.deepEqual(errors, [])
    }
    return { view, read, table, checkSelectionReset, hidden, finish }
}
