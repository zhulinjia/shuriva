import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { arch, cpus, platform, totalmem } from "node:os"
import { extname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { build } from "vite"

const root = fileURLToPath(new URL("../", import.meta.url))
const entry = "tests/fixtures/transform-sandbox.html"
const workerPolicy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'"
const pagePolicy = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'"
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".wasm": "application/wasm", ".css": "text/css" }

// Use the application's Vite config and its real Worker build. Do not start the development proxy,
// copy public files, expose source directories, write dist, or load any guest in Node.
async function buildAssets() {
    const outputs = await build({
        root, configFile: join(root, "vite.config.ts"), mode: "production", publicDir: false, logLevel: "warn",
        build: { write: false, rolldownOptions: { input: join(root, entry) } },
    })
    const assets = new Map()
    for (const bundle of [outputs].flat()) {
        for (const item of bundle.output) {
            const bytes = Buffer.from(item.type === "chunk" ? item.code : item.source)
            if (item.fileName.endsWith(".js")) assert.ok(bytes.length <= 500_000, "Oversize JS chunk: " + item.fileName)
            assets.set("/" + item.fileName, bytes)
        }
    }
    assert.ok(assets.has("/" + entry))
    assert.ok([...assets.keys()].some((path) => path.endsWith(".wasm")), "Wasm must be a separate asset")
    console.log("Production assets", Object.fromEntries([...assets].map(([key, bytes]) => [key, bytes.length])))
    return assets
}

function serve(assets) {
    const stats = { workerHead: 0, workerGet: 0, wasm: 0 }
    let fault
    const server = createServer((request, response) => {
        const path = request.url.split("?")[0]
        let data = assets.get(path)
        if (!data || !["GET", "HEAD"].includes(request.method)) return response.writeHead(404).end()
        const worker = path.includes("sandbox-worker") && path.endsWith(".js")
        const wasm = path.endsWith(".wasm")
        if (worker) stats[request.method === "HEAD" ? "workerHead" : "workerGet"]++
        if (wasm) stats.wasm++
        response.setHeader("Content-Type", types[extname(path)] ?? "application/octet-stream")
        response.setHeader("Cache-Control", "no-store")
        response.setHeader("Cross-Origin-Opener-Policy", "same-origin")
        response.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
        response.setHeader("X-Content-Type-Options", "nosniff")
        const noPolicy = worker && (fault === "missing-policy" || (fault === "missing-get-policy" && request.method === "GET"))
        if (!noPolicy) response.setHeader("Content-Security-Policy", worker ? workerPolicy : pagePolicy)
        if (wasm && fault === "missing-engine") return response.writeHead(503).end()
        if (wasm && fault === "wrong-mime") response.setHeader("Content-Type", "application/octet-stream")
        if (wasm && fault === "wrong-hash") data = Buffer.concat([data, Buffer.from([0])])
        if (worker && fault === "no-ready" && request.method === "GET") data = Buffer.alloc(0)
        response.setHeader("Content-Length", data.length)
        response.end(request.method === "HEAD" ? undefined : data)
    })
    return { server, stats, fail(mode) { fault = mode } }
}

function percentiles(values) {
    const sorted = [...values].sort((a, b) => a - b)
    const at = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
    return { samples: sorted.length, p50: at(0.5), p95: at(0.95) }
}

async function measure(page, mode) {
    const cold = []
    const prepare = []
    const execute = []
    const longTasks = []
    const failures = []
    let peak = 0
    // Each reload starts a new document with no module state, Worker or in-memory engine.
    for (let i = 0; i < 30; i++) {
        await page.reload()
        const sample = await page.evaluate((name) => window.transformHarness.benchmark(name, 1), mode)
        cold.push(...sample.elapsed)
        prepare.push(...sample.prepare)
        execute.push(...sample.execute)
        failures.push(...sample.failures.map((item) => ({ ...item, cold: i })))
        longTasks.push(...sample.longTasks)
        peak = Math.max(peak, sample.peak)
    }
    console.log(mode, "cold", percentiles(cold), "failed", failures.length)
    const warm = await page.evaluate((name) => window.transformHarness.benchmark(name, 100), mode)
    console.log(mode, "warm", percentiles(warm.elapsed), "failed", warm.failures.length)
    failures.push(...warm.failures)
    longTasks.push(...warm.longTasks)
    return {
        cold: percentiles(cold), warm: percentiles(warm.elapsed), failed: failures.length, firstFailure: failures[0],
        ...prepare.length ? {
            coldPrepare: percentiles(prepare), coldExecute: percentiles(execute),
            warmPrepare: percentiles(warm.prepare), warmExecute: percentiles(warm.execute),
        } : {},
        peakSampledPageHeap: Math.max(peak, warm.peak), longestTask: Math.max(0, ...longTasks),
    }
}

// A separate run observes trusted engine allocation and message sizes. It never participates in timing samples.
async function sampleMemory(page) {
    const warm = await page.evaluate(() => window.transformHarness.benchmark("value", 1))
    assert.deepEqual(warm.failures, [])
    const workers = page.workers()
    assert.equal(workers.length, await page.evaluate(() => Math.min(4, navigator.hardwareConcurrency || 1)))
    await Promise.all(workers.map((worker) => worker.evaluate(() => {
        const prototype = WebAssembly.Memory.prototype
        const descriptor = Object.getOwnPropertyDescriptor(prototype, "buffer")
        const grow = prototype.grow
        let peak = 0
        function observe(memory) {
            const buffer = descriptor.get.call(memory)
            peak = Math.max(peak, buffer.byteLength)
            return buffer
        }
        Object.defineProperty(prototype, "buffer", { ...descriptor, get() { return observe(this) } })
        prototype.grow = function (pages) {
            const result = grow.call(this, pages)
            observe(this)
            return result
        }
        self.readLinearPeak = () => peak
    })))
    const sizes = await page.evaluate(() => window.transformHarness.memoryProbe())
    const linear = await Promise.all(workers.map((worker) => worker.evaluate(() => self.readLinearPeak())))
    assert.ok(linear.every((bytes) => bytes > 0))
    console.log("Bytes per Worker (Wasm memory and UTF-8 JSON payload estimates)", { linear, ...sizes })
    for (const worker of workers) {
        if (page.workers().includes(worker)) await worker.waitForEvent("close", { timeout: 5000 })
    }
    assert.equal(page.workers().length, 0)
}

test("isolated browser transforms in a production Vite build", { timeout: 360_000 }, async (t) => {
    const assets = await buildAssets()
    const { server, stats, fail } = serve(assets)
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.close(); server.closeAllConnections() })
    const origin = "http://127.0.0.1:" + server.address().port
    const browser = await chromium.launch({
        channel: process.env.SHURIVA_BROWSER_CHANNEL || "chrome",
        executablePath: process.env.SHURIVA_BROWSER_EXECUTABLE,
        args: ["--enable-precise-memory-info"],
    })
    const stop = () => browser.close()
    t.signal.addEventListener("abort", stop, { once: true })
    t.after(stop)
    console.log("Browser environment", { version: browser.version(), os: platform(), arch: arch(), cpu: cpus()[0]?.model, ram: totalmem() })
    const context = await browser.newContext({ serviceWorkers: "block" })
    const unexpected = []
    await context.route("**/*", (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin && assets.has(url.pathname)) return route.continue()
        unexpected.push(route.request().resourceType())
        return route.abort()
    })
    const page = await context.newPage()
    page.on("pageerror", (error) => unexpected.push(error.name))
    await page.goto(origin + "/" + entry)
    assert.ok(await page.evaluate(() => Boolean(window.transformHarness)), "Browser harness failed to initialize")
    if (process.argv.includes("--contracts")) {
        console.log("Guest contract checks only. Performance and deployment fault tests skipped.")
        await page.evaluate(() => window.transformHarness.check())
        assert.ok(stats.workerHead > 0 && stats.workerGet > 0 && stats.wasm > 0, "Missing real Worker or Wasm")
        assert.deepEqual(unexpected, [])
        return
    }
    if (process.argv.includes("--memory")) {
        console.log("Memory sample only. Full acceptance checks skipped.")
        await sampleMemory(page)
        assert.deepEqual(unexpected, [])
        return
    }
    if (process.argv.includes("--smoke")) {
        console.log("Timing sample only. Full acceptance checks skipped.")
        for (const mode of ["value", "row", "page"]) {
            const sample = await page.evaluate((name) => window.transformHarness.benchmark(name, 5), mode)
            const one = await page.evaluate((name) => window.transformHarness.benchmark(name, 5, 1), mode)
            const ms = (values) => values.map((value) => Number(value.toFixed(2)))
            console.log(mode, { elapsed: ms(sample.elapsed), prepare: ms(sample.prepare), execute: ms(sample.execute), one: ms(one.elapsed) })
            assert.deepEqual([...sample.failures, ...one.failures], [])
        }
        assert.deepEqual(unexpected, [])
        return
    }
    const timings = { raw: await measure(page, "raw") }
    assert.deepEqual(stats, { workerGet: 0, workerHead: 0, wasm: 0 }, "Raw output must not load the script engine")

    for (const fault of ["missing-policy", "missing-get-policy", "missing-engine", "wrong-mime", "wrong-hash", "no-ready"]) {
        fail(fault)
        await page.reload()
        const result = await page.evaluate(() => window.transformHarness.probe())
        assert.deepEqual(result, { ok: false, code: "unavailable" }, fault)
    }
    fail()
    await page.reload()
    await page.evaluate(() => window.transformHarness.check())
    assert.ok(stats.workerHead > 0 && stats.workerGet > 0 && stats.wasm > 0, "Missing actual Worker, preflight or Wasm request")
    console.log("Isolation, error handling and recovery passed")
    for (const mode of ["value", "row", "page"]) timings[mode] = await measure(page, mode)
    console.log("200 rows per batch, milliseconds", timings)

    const cdp = await context.newCDPSession(page)
    const memory = async () => {
        await cdp.send("HeapProfiler.collectGarbage")
        return cdp.send("Runtime.getHeapUsage")
    }
    const samples = [await memory()]
    for (const [mode, count] of [["value", 167], ["row", 167], ["page", 166]]) {
        const heap = await page.evaluate(([name, n]) => window.transformHarness.cancel(name, n), [mode, count])
        console.log("Cancelled and replaced", { mode, count, sampledPageHeap: heap })
        samples.push(await memory())
    }
    console.log("Main-page heap after collection, bytes", samples)
    console.log("Local resource requests", stats)
    assert.deepEqual(unexpected, [], "Unexpected network request or uncaught browser exception")
    for (const [mode, measurement] of Object.entries(timings)) {
        assert.equal(measurement.failed, 0, mode + " normal batches failed")
        assert.ok(measurement.cold.p95 <= 1000, mode + " page-cold p95 exceeds 1 s")
        assert.ok(measurement.warm.p95 <= 100, mode + " prewarmed p95 exceeds 100 ms")
        assert.ok(measurement.longestTask < 50, mode + " introduced a main-thread long task")
    }
})
