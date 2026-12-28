import assert from "node:assert/strict"

// Prepare a fresh source per scenario. Permission setup remains explicit in each test.
export async function createChartSource(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const post = async (path, data) => {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await (await page.request.get(origin + "/test-info")).json()
    const source = await post("/api/datasources", { name: "支付验收库", engine: "sqlite", config: { path: paymentPath } })
    return { headers, post, source }
}
