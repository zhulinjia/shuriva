import assert from "node:assert/strict"

export async function openTable(page, origin, settings = {}) {
    const headers = { origin, "x-shuriva-request": "1" }
    const login = await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })
    assert.ok(login.ok())
    const [source] = await (await page.request.get(origin + "/api/datasources")).json()
    const response = await page.request.post(origin + "/api/workspaces", {
        headers,
        data: {
            version: 2, title: "表格验收",
            queries: [{ id: "records", operation: { id: "data.query", version: 2 },
                sql: "SELECT id, name, status FROM records ORDER BY id", identity: "id", datasourceId: source.id, table: "records", fields: ["id", "name", "status"] }],
            components: [{ id: "list", type: "table", title: "记录表", queryId: "records", ...settings }],
        },
    })
    assert.equal(response.status(), 201, await response.text())
    const { id } = await response.json()
    const writes = []
    const errors = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("request", (request) => {
        if (request.url().endsWith("/api/assistant/turns") || request.method() === "PUT") writes.push(request.url())
    })
    const button = (name) => page.getByRole("button", { name, exact: true })
    const cell = (name) => page.getByRole("cell", { name, exact: true })
    const checkbox = (name) => page.getByRole("checkbox", { name, exact: true })
    await page.goto(origin + "/community?workspace=" + id)
    await cell("Alpha").waitFor()
    return { id, button, cell, checkbox, errors, writes }
}
