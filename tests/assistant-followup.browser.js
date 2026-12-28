import assert from "node:assert/strict"
import { grantFixture } from "./fixtures/browser-access.js"

export default async function assistantFollowup(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    async function post(path, data) {
        const response = await page.request.post(origin + path, { headers, data })
        assert.ok(response.ok(), await response.text())
        return response.json()
    }
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    await post("/api/auth/login", { username: "admin", password: "shuriva" })
    const { paymentPath } = await info()
    const source = await post("/api/datasources", { name: "支付验收库", engine: "sqlite", config: { path: paymentPath } })
    await grantFixture(page, origin, source.id)
    const saved = await post("/api/workspaces", {
        version: 2, title: "金额精度",
        queries: [{
            id: "payments", datasourceId: source.id, table: "payments", fields: ["payment_id", "user_id", "amount"],
            operation: { id: "data.query", version: 2 }, sql: "SELECT payment_id, user_id, amount FROM payments ORDER BY payment_id", limit: 5,
        }],
        components: ["paymentsFirst", "paymentsSecond"].map((id, index) => ({
            id, queryId: "payments", type: "table", title: index ? "第二张表" : "第一张表",
            columns: [{ field: "amount", label: "金额", format: "number", precision: 1 }],
        })),
    })
    const endpoint = origin + "/api/workspaces/" + saved.id
    const turns = origin + "/api/assistant/turns"
    const writes = []
    page.on("request", request => {
        if (request.method() === "PUT" && request.url() === endpoint) writes.push(request)
    })
    const initial = await info()
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const cell = (name, value) => page.getByRole("region", { name, exact: true }).getByText(value, { exact: true })
    async function edit(text, precision) {
        await cell("第一张表", "600.0").waitFor()
        if (!await editor.isVisible()) await page.getByRole("button", { name: "展开 AI", exact: true }).click()
        await editor.fill(text)
        const [result, persisted] = await Promise.all([
            page.waitForResponse(turns).then(async response => {
                const body = await response.json()
                assert.ok(response.ok(), body.code)
                assert.ok(body.blocks.some(b => b.kind === "draft" && b.mode === "edit"), text)
                return { input: response.request().postDataJSON(), body }
            }),
            page.waitForResponse(r => r.url() === endpoint && r.request().method() === "PUT"),
            editor.press("Enter"),
        ])
        assert.ok(persisted.ok())
        const next = await persisted.json()
        const expected = structuredClone(saved.document)
        expected.components[1].columns[0].precision = precision
        assert.deepEqual(next.document, expected)
        assert.equal(next.revision, saved.revision + writes.length)
        await cell("第二张表", "600." + "0".repeat(precision)).waitFor()
        await cell("第一张表", "600.0").waitFor()
        return result
    }

    await page.goto(origin + "/community?workspace=" + saved.id)
    const first = await edit("第二张表的金额保留两位小数", 2)
    assert.ok(first.body.dialogueRef)
    await page.reload()
    const next = await edit("再多一位", 3)
    assert.equal(next.input.instruction, "再多一位")
    assert.equal(next.input.conversationId, first.input.conversationId)
    assert.equal(next.input.dialogueRef, first.body.dialogueRef)
    assert.equal(next.input.restoreHistory, true)
    assert.equal(next.input.editor.recent, undefined)
    assert.equal(next.input.focus, undefined)
    assert.equal(writes.length, 2)
    const final = await info()
    assert.equal(final.generationRequests - initial.generationRequests, 3)
    assert.equal(final.unexpectedRequests, 0)
    assert.deepEqual(errors, [])
}
