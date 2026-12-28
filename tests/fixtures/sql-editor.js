import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

// Supply a proposal in the disposable browser fixture. The editor, permissions,
// preview and approval flow still go through the real UI and database service.
export async function openSqlEditor(page, { keyboard = false, fits, saved = false } = {}) {
    const button = name => page.getByRole("button", { name, exact: true })
    const editor = page.getByRole("dialog", { name: "SQL 编辑器", exact: true })
    await page.getByRole("button", { name: /^(展开|收起) AI$/ }).waitFor()
    assert.equal(await button("更多操作").count(), 0)
    assert.equal(await button("SQL").count(), 0)
    if (await button("展开 AI").isVisible()) await button("展开 AI").click()
    // These workspaces already contain a query. Its saved entry and proposal review are separate.
    assert.equal(await button("已保存的 SQL").count(), 1)
    const trigger = saved ? button("已保存的 SQL") : button("核对 SQL 提案").last()
    if (!saved && !await trigger.isVisible()) {
        await page.route("**/api/assistant/turns", route => {
            const { requestId, editor } = route.request().postDataJSON()
            const { datasourceId, table } = editor.document.queries[0]
            return route.fulfill({ json: { requestId, traceId: randomUUID(), blocks: [{
                kind: "sql", sourceId: datasourceId, table, operation: "select",
                workspace: { id: editor.workspaceId, revision: editor.revision },
                sql: "SELECT id FROM records", text: "请核对查询。",
            }] } })
        }, { times: 1 })
        await page.getByLabel("描述工作台需求", { exact: true }).fill("准备查看记录编号的 SQL 提案")
        await button("发送").click()
    }
    await trigger.waitFor()
    if (fits) await fits(trigger)
    const requests = []
    const record = request => {
        const path = new URL(request.url()).pathname
        if (/^\/api\/(?:database\/|workspaces\/(?:preview|query-details)$)/.test(path)) requests.push(path)
    }
    page.on("request", record)
    try {
        if (keyboard) await trigger.press("Enter")
        else await trigger.click()
        await editor.getByLabel("SQL 语句", { exact: true }).waitFor()
        assert.deepEqual(requests, [], "Opening the editor must not submit SQL")
    } finally { page.off("request", record) }
}
