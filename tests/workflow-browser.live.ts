import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { createApp } from "../server/app.js"
import { startRefundSandbox } from "./fixtures/refund-sandbox.js"
import { workflowFixture, type WorkflowFixture } from "./fixtures/workflow-pilot.js"

async function openSaved(fixture: WorkflowFixture) {
    const { storage, workflows, resources } = fixture
    const app = await createApp(storage, { workflows, serveStatic: true })
    resources.defer(() => app.close())
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const browser = await chromium.launch({ channel: "chrome" })
    resources.defer(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(15_000)
    const scenario = await import(new URL("./fixtures/workflow.browser.js", import.meta.url).href)
    await page.goto(origin + "/community")
    await page.getByLabel("管理员账号").fill("admin")
    await page.getByLabel("密码", { exact: true }).fill("shuriva")
    await page.getByRole("button", { name: "登录", exact: true }).click()
    await page.getByRole("main").getByRole("button", { name: "结算验收", exact: true }).click()
    return { page, origin, scenario }
}

test("Chrome exports only the saved, authorized page and never dispatches from preview", async (t) => {
    const fixture = await workflowFixture(t)
    const { page, origin, scenario } = await openSaved(fixture)
    await scenario.testExport(page, origin)
    assert.equal(fixture.storage.db.prepare("SELECT * FROM export_audit WHERE event='released'").all().length, 2)
})

test("Chrome rechecks a selected row and a narrower CSV projection before download", async (t) => {
    const fixture = await workflowFixture(t)
    const { page, origin, scenario } = await openSaved(fixture)
    await scenario.testSelectedExport(page, origin)
    assert.deepEqual(fixture.storage.db.prepare("SELECT row_count FROM export_audit WHERE event='released'").all(), [{ row_count: 1 }])
})

test("Chrome keeps the chooser open for oversized CSV and checks only visible authorized defaults", async (t) => {
    const fixture = await workflowFixture(t, undefined, { oversizedExport: true })
    const { page, origin, scenario } = await openSaved(fixture)
    await scenario.testOversizedExport(page, origin)
    assert.deepEqual(fixture.storage.db.prepare("SELECT row_count FROM export_audit WHERE event='released'").all(), [{ row_count: 6 }])
})

test("Chrome discards a pending refund preview on paging without unmounting the table", async (t) => {
    const sandbox = await startRefundSandbox()
    t.after(() => sandbox.close())
    const fixture = await workflowFixture(t, sandbox.endpoint)
    const { page, origin, scenario } = await openSaved(fixture)
    await scenario.testPendingRefund(page, origin)
    assert.equal(sandbox.calls.posts, 0)
})

test("Chrome cancels safely, submits once and reconciles the original application after a lost response and reload", async (t) => {
    const sandbox = await startRefundSandbox()
    t.after(() => sandbox.close())
    sandbox.mode = "disconnect"
    const fixture = await workflowFixture(t, sandbox.endpoint)
    const { page, origin, scenario } = await openSaved(fixture)
    await scenario.testRefund(page, origin)
    assert.deepEqual(sandbox.calls, { posts: 1, gets: 1, accepted: 1 })
})
