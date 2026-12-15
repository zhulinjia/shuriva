import assert from "node:assert/strict"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { createApp } from "../server/app.js"
import { noteFixture } from "./fixtures/note-pilot.js"

test("Chrome: saved note confirmation, cancellation, disconnect and status recovery", async (t) => {
    const fixture = await noteFixture(t)
    const { resources, pg, storage, pilot } = fixture
    const app = await createApp(storage, { serveStatic: true, notes: { pilot } })
    resources.defer(() => app.close())
    const origin = await app.listen({ host: "127.0.0.1", port: 0 })
    const browser = await chromium.launch({ channel: "chrome" })
    resources.defer(() => browser.close())
    const scenario = await import(new URL("./fixtures/note-action.browser.js", import.meta.url).href)
    const page = await browser.newPage()
    await scenario.default(page, origin)
    await scenario.revisionConflict(page, origin, fixture.saved.id)
    await scenario.disabled(page, () => { fixture.grant.enabled = false })
    assert.equal(await pg.receiptCount(), 1)
    assert.equal((await pg.row()).note, "已联系")
    assert.equal((await pg.row()).version, 8)
    assert.equal((await pg.row(2)).version, 7)
})
