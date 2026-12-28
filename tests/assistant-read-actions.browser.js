import { fixtureAccess, grantFixture } from "./fixtures/browser-access.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"

// Real UI and SQLite. The loopback model only proposes reads. No action handlers are installed.
export default async function readActions(page, origin) {
    const headers = { origin, "x-shuriva-request": "1" }
    const info = async () => (await page.request.get(origin + "/test-info")).json()
    const { relatedPath } = await info()
    const before = await readFile(relatedPath)
    assert.ok((await page.request.post(origin + "/api/auth/login", { headers, data: { username: "admin", password: "shuriva" } })).ok())
    const created = await page.request.post(origin + "/api/datasources", {
        headers, data: { name: "关联验收库", engine: "sqlite", config: { path: relatedPath } },
    })
    assert.ok(created.ok())
    const { id } = await created.json()
    await grantFixture(page, origin, id)
    const source = origin + "/api/datasources/" + id
    const relationId = randomUUID()
    async function map(from) {
        const { preferences, tables } = await (await page.request.get(source + "/schema")).json()
        const relation = { id: relationId, description: "", fromTable: "payments", toTable: "members", mappings: [{ from, to: "id" }] }
        const result = await page.request.put(source + "/metadata", { headers, data: { ...preferences, access:fixtureAccess(tables),relations: [relation] } })
        assert.ok(result.ok(), await result.text())
    }

    const button = (name) => page.getByRole("button", { name, exact: true }).first()
    const members = page.getByRole("region", { name: "会员列表", exact: true })
    const child = page.getByRole("region", { name: "成功流水", exact: true })
    const calls = []
    const downloads = []
    const outside = []
    page.on("download", (item) => downloads.push(item.suggestedFilename()))
    page.on("request", (request) => {
        const url = new URL(request.url())
        if (/^https?:$/.test(url.protocol) && url.origin !== origin) outside.push(url.origin)
        if (url.pathname.startsWith("/api/") && request.method() !== "GET") calls.push(url.pathname)
    })
    async function start(text) {
        await page.goto(origin + "/community?workspace=new")
        await button("选择数据源").click()
        await page.getByLabel("选择 关联验收库").check()
        await button("确认选择").click()
        const field = page.getByRole("textbox", { name: "描述你想完成的业务任务" })
        await field.fill(text)
        const next = page.waitForResponse(origin + "/api/assistant/turns")
        await field.press("Enter")
        const body = await (await next).json()
        assert.ok(body.blocks?.some(block => block.kind === "draft"),JSON.stringify(body))
        await members.getByRole("cell", { name: "小林" }).first().waitFor()
    }
    async function save() {
        const request = page.waitForResponse((r) => r.url() === origin + "/api/workspaces" && r.request().method() === "POST")
        // The preview rows remain visible during the first read of the saved version.
        const parentRead = page.waitForResponse((response) =>
            /\/api\/workspaces\/[^/]+\/query$/.test(response.url()) && response.request().postDataJSON()?.componentId === "members" &&
            response.request().headers()["x-shuriva-page-info"] !== "total")
        await button("保存工作台").click()
        const response = await request
        assert.ok(response.ok())
        await button("保存工作台").waitFor({ state: "hidden" })
        await button("收起 AI").waitFor()
        const saved = await response.json()
        const loaded = await parentRead
        assert.equal(loaded.url(), origin + "/api/workspaces/" + saved.id + "/query")
        assert.equal(loaded.request().postDataJSON().revision, saved.revision)
        assert.ok(loaded.ok(), await loaded.text())
        return saved
    }
    await start("查会员、改备注、导出名单、申请退款")
    await page.getByText(/修改备注、导出名单和申请退款均未开放/).first().waitFor()
    const mixed = await save()
    assert.equal(mixed.document.components.length, 1)
    assert.equal(mixed.document.queries.length, 1)
    assert.equal(mixed.document.actions, undefined)
    await members.getByRole("cell", { name: "小林" }).first().waitFor()
    assert.deepEqual([...new Set(calls)], ["/api/assistant/turns", "/api/workspaces/preview", "/api/workspaces", `/api/workspaces/${mixed.id}/query`])
    assert.deepEqual(await readFile(relatedPath), before)
    assert.deepEqual(downloads, [])
    assert.deepEqual(outside, [])
    assert.equal((await info()).unexpectedRequests, 0)

    await map("member_id")
    await start("按会员查看成功流水，state=PAID")
    // Change the mapping only after the saved parent has loaded. Changing it mid-read
    // legitimately invalidates the parent query and never exercises the stale child binding.
    const saved = await save()
    await button("查看关联记录：1").waitFor()
    assert.equal(saved.document.components[1].rowsFrom.relationId, relationId)
    await button("查看关联记录：1").click()
    await child.getByRole("cell", { name: "130", exact: true }).waitFor()
    await child.getByText("共 3 条", { exact: true }).waitFor()
    await button("查看关联记录：1").click()
    await child.getByText(/请先在/).waitFor()
    await map("referrer_id")
    const changedMapping = page.waitForResponse(response => response.url() === origin + "/api/workspaces/" + saved.id + "/query"
        && response.request().postDataJSON().componentId === "payments")
    await button("查看关联记录：1").click()
    const failed = await changedMapping
    assert.equal(failed.status(), 400, await failed.text())
    assert.equal((await failed.json()).rows, undefined)
    await child.getByRole("alert").waitFor()
    assert.match(await child.getByRole("alert").innerText(), /重新绑定/)
    const url = origin + "/api/workspaces/" + saved.id
    const review = page.getByRole("dialog", { name: "确认工作台变更" })
    const editor = page.getByLabel("描述工作台需求", { exact: true })
    const instruction = "按最新关系重新绑定到推荐人"
    async function propose() {
        const result = page.waitForResponse(origin + "/api/assistant/turns")
        await button("发送").click()
        const response = await result
        assert.ok(response.ok(), await response.text())
        await review.getByText(/payments\.member_id.*payments\.referrer_id/).waitFor()
        assert.equal(await child.getByRole("cell").count(), 0)
        return response.request().postDataJSON()
    }
    await editor.fill(instruction)
    const first = await propose()
    await review.getByRole("button", { name: "保留当前草稿" }).click()
    await page.getByText("已取消本次修改，草稿保持不变。").waitFor()
    await child.getByRole("alert").waitFor()
    assert.equal(await editor.inputValue(), instruction)
    assert.deepEqual(await (await page.request.get(url)).json(), saved)
    const retried = await propose()
    assert.deepEqual(retried.editor, first.editor)
    assert.deepEqual(retried.continuation, first.continuation)
    const committing = page.waitForResponse((r) => r.url() === url && r.request().method() === "PUT")
    const refreshed = page.waitForResponse((r) => r.url() === url + "/query"
        && r.request().postDataJSON().componentId === "members" && r.request().postDataJSON().revision === saved.revision + 1)
    await review.getByRole("button", { name: "确认并保存" }).click()
    const updated = await (await committing).json()
    assert.equal(updated.id, saved.id)
    assert.equal(updated.revision, saved.revision + 1)
    assert.equal(updated.document.components[1].rowsFrom.childField, "referrer_id")
    assert.ok((await refreshed).ok())
    await page.getByText("已自动保存", { exact: true }).waitFor()
    await child.getByText(/请先在/).waitFor()
    await button("查看关联记录：1").click()
    await child.getByRole("cell", { name: "210", exact: true }).waitFor()
    assert.deepEqual(await (await page.request.get(url)).json(), updated)
    assert.deepEqual(await readFile(relatedPath), before)
}
