import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { extname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { build } from "vite"

const root = fileURLToPath(new URL("../", import.meta.url))
const workerPolicy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'"
const pagePolicy = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'"
const types = { ".js": "text/javascript", ".wasm": "application/wasm", ".css": "text/css" }

// Bundle the actual browser runtime in memory. This host has no access to the development proxy.
async function buildAssets() {
    const input = join(root, "tests/fixtures/transform-runtime.ts")
    const output = await build({
        root, configFile: join(root, "vite.config.ts"), mode: "production", publicDir: false, logLevel: "warn",
        build: { write: false, rolldownOptions: { input } },
    })
    const assets = new Map()
    for (const bundle of [output].flat()) {
        for (const item of bundle.output) {
            const path = "/" + item.fileName
            assets.set(path, Buffer.from(item.type === "chunk" ? item.code : item.source))
            if (item.type === "chunk" && item.isEntry) {
                assets.set("/", Buffer.from('<!doctype html><title>Runtime tests</title><script type="module" src="' + path + '"></script>'))
            }
        }
    }
    assert.ok(assets.has("/"))
    return assets
}

async function host(t) {
    const assets = await buildAssets()
    let engines = 0
    const server = createServer((request, response) => {
        const path = request.url.split("?")[0]
        if (!assets.has(path) || !["GET", "HEAD"].includes(request.method)) return response.writeHead(404).end()
        const worker = path.includes("sandbox-worker") && path.endsWith(".js")
        if (worker || path.endsWith(".wasm")) engines++
        response.setHeader("Content-Type", types[extname(path)] ?? "text/html; charset=utf-8")
        response.setHeader("Cache-Control", "no-store")
        response.setHeader("Content-Security-Policy", worker ? workerPolicy : pagePolicy)
        response.setHeader("Cross-Origin-Opener-Policy", "same-origin")
        response.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
        response.end(request.method === "HEAD" ? undefined : assets.get(path))
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.close(); server.closeAllConnections() })
    const origin = "http://127.0.0.1:" + server.address().port
    const browser = await chromium.launch({
        channel: process.env.SHURIVA_BROWSER_CHANNEL || "chrome",
        executablePath: process.env.SHURIVA_BROWSER_EXECUTABLE,
    })
    const stop = () => browser.close()
    t.signal.addEventListener("abort", stop, { once: true })
    t.after(stop)
    const context = await browser.newContext({ serviceWorkers: "block" })
    const unexpected = []
    await context.route("**/*", (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin && assets.has(url.pathname)) return route.continue()
        unexpected.push(route.request().resourceType())
        return route.abort()
    })
    async function open(storage = true) {
        const page = await context.newPage()
        page.on("pageerror", (error) => unexpected.push(error.name))
        if (!storage) await page.addInitScript(() => {
            Object.defineProperty(window, "localStorage", {
                get() { throw new DOMException("storage disabled", "SecurityError") },
            })
        })
        await page.goto(origin)
        assert.ok(await page.evaluate(() => Boolean(window.transformRuntime)))
        return page
    }
    return { open, context, unexpected, engines: () => engines }
}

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
    console.log("Bounded queue, immutable job, read budget, retry and new read passed")

    const noStorage = await open(false)
    const blocked = engines()
    await noStorage.evaluate(() => window.transformRuntime.noStorage())
    assert.equal(engines(), blocked, "automatic execution without safety storage")
    assert.deepEqual(unexpected, [], "unexpected network request or uncaught exception")
})
