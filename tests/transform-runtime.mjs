import assert from "node:assert/strict"
import test from "node:test"
import { host } from "./fixtures/transform-host.mjs"

// Only this isolated browser context sees these simulated HTTP responses.
async function verifyDisplay(page, engines) {
    const path = page.url() + "api/workspaces/transforms/"
    const calls = []
    const grant = () => ({ ttlMs: 1500, expiresAt: Date.now() + 1500, instanceId: "a".repeat(64) })
    const request = { read: "r".repeat(43), componentId: "private", target: "label", digest: "d".repeat(43) }
    const lease = "l".repeat(43)
    const source = 'function transform(v) { return v === "local-input-sentinel" ? "projected" : null }'
    await page.route(path + "*", (route) => {
        const req = route.request()
        calls.push({ method: req.method(), path: req.url().slice(path.length), body: req.postDataJSON() })
        if (calls.length === 1) return route.fulfill({ status: 403, json: { code: "workspace_transform_confirmation" } })
        if (calls.length === 2) return route.fulfill({ json: { ...grant(), source, lease, fields: ["label"] } })
        if (calls.length === 3) return route.fulfill({ json: grant() })
        return route.fulfill({ status: 403, json: { code: "workspace_transform_paused" } })
    })
    await page.evaluate(() => window.transformRuntime.display("history"))
    assert.equal(calls.length, 0, "historical preview started automatically")
    await page.evaluate(() => window.transformRuntime.display("denied"))
    assert.equal(engines(), 0, "denied request started an engine")
    await page.evaluate(() => window.transformRuntime.display("leased"))
    assert.deepEqual(calls, [
        { method: "POST", path: "run", body: request },
        { method: "POST", path: "run", body: { ...request, confirmed: true } },
        { method: "POST", path: "renew", body: { leases: [lease] } },
        { method: "POST", path: "renew", body: { leases: [lease] } },
    ], "unexpected authorization request or transmitted private data")
    await page.unroute(path + "*")
}

test("production browser transform runtime", { timeout: 90_000 }, async (t) => {
    const { open, context, unexpected, engines } = await host(t)
    const page = await open()
    assert.equal(engines(), 0, "no engine resources before first use")
    await verifyDisplay(page, engines)
    console.log("Simulated permission challenge, lease renewal and revocation passed")
    await page.evaluate(() => window.transformRuntime.projection())
    assert.ok(engines() > 0)
    console.log("Projection, unselected fields, matched nulls and row placement passed")
    await page.evaluate(() => window.transformRuntime.scheduling())
    await page.evaluate(() => window.transformRuntime.failureModes())
    await page.reload()
    const before = engines()
    await page.evaluate(() => window.transformRuntime.afterReload())
    assert.ok(engines() > before, "manual resume did not start a new engine")
    console.log("A/B/A, queue cancellation, failure thresholds, reload and resume passed")

    await page.evaluate(() => window.transformRuntime.startWatching())
    await context.setOffline(true)
    await page.waitForFunction(() => !window.transformRuntime.foreground())
    await page.evaluate(() => window.transformRuntime.checkOffline())
    await context.setOffline(false)
    await page.waitForFunction(() => window.transformRuntime.foreground())
    await page.evaluate(() => window.transformRuntime.lifecycle())
    console.log("Offline, online, page lifetime and session expiry passed")

    const second = await open()
    await page.evaluate(() => window.transformRuntime.begin())
    assert.equal(await second.evaluate(() => window.transformRuntime.interruptedPaused()), false, "live tab mistaken for crash")
    await second.evaluate(() => window.transformRuntime.pauseInterrupted())
    await page.evaluate(() => window.transformRuntime.pausedFromAnotherTab())
    assert.equal(await second.evaluate(() => window.transformRuntime.interruptedPaused()), false, "local resume was not shared")
    await page.evaluate(() => window.transformRuntime.begin())
    await page.close()
    await second.reload()
    async function verifyRecovery() {
        const suspended = engines()
        await second.evaluate(() => window.transformRuntime.display("orphan"))
        assert.equal(engines(), suspended, "interrupted execution restarted before manual recovery")
        assert.deepEqual(unexpected, [], "source requested before manual recovery")
        await second.evaluate(() => window.transformRuntime.recovered())
    }
    await verifyRecovery()
    await second.evaluate(() => window.transformRuntime.begin())
    await second.reload()
    await verifyRecovery()
    console.log("Live tab, interrupted execution, restart and explicit recovery passed")

    await second.reload()
    await second.evaluate(() => window.transformRuntime.budgets())
    console.log("100 queued targets, immutable job, live input limits and new reads passed")

    const noStorage = await open(false)
    const blocked = engines()
    await noStorage.evaluate(() => window.transformRuntime.noStorage())
    assert.equal(engines(), blocked, "automatic execution without safety storage")
    assert.deepEqual(unexpected, [], "unexpected network request or uncaught exception")
})

test("independent scripts on a 200-row table", { timeout: 120_000 }, async (t) => {
    const { open, unexpected, engines } = await host(t)
    const page = await open()
    const path = page.url() + "api/workspaces/transforms/"
    const grant = () => ({ ttlMs: 30_000, expiresAt: Date.now() + 30_000, instanceId: "a".repeat(64) })
    const calls = []
    const sources = new Set()
    await page.route(path + "renew", route => route.fulfill({ json: grant() }))
    await page.route(path + "run", route => {
        const request = route.request().postDataJSON()
        calls.push(request)
        const { target } = request
        const i = Number(target.slice(1))
        const input = i % 3 === 0 ? "v" : "v." + target
        const expression = `"${target}/" + ((${input} + ${i}) * ${i + 2})`
        const source = i % 3 === 2
            ? `rows => rows.map((v, index) => ({ index, value: ${expression} }))`
            : `v => ${expression}`
        sources.add(source)
        return route.fulfill({ json: { ...grant(), lease: target.padStart(43, "l"), fields: [target], source } })
    })
    assert.equal(engines(), 0)
    for (const [round, count] of [1, 1, 10, 16, 17, 30, 50, 100].entries()) {
        const read = String(round).padStart(43, "r")
        calls.length = 0
        sources.clear()
        const result = await page.evaluate(([n, token]) => window.transformRuntime.scale(n, token), [count, read])
        assert.equal(result.cells, 200 * count)
        assert.equal(sources.size, count, "missing independent source")
        const byTarget = (a, b) => Number(a.target.slice(1)) - Number(b.target.slice(1))
        assert.deepEqual(calls.toSorted(byTarget), Array.from({ length: count }, (_, i) => ({
            componentId: "scale", read, target: "c" + i, digest: ("c" + i).padEnd(43, "_"),
        })), "missing, repeated, or out-of-scope request")
        assert.ok(engines() > 0, "no real sandbox worker")
        console.log(round ? "warm" : "cold", JSON.stringify(result, (_, v) => typeof v === "number" ? +v.toFixed(2) : v))
    }
    assert.deepEqual(unexpected, [], "unexpected network request or uncaught exception")
})
