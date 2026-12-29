import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"
import { build } from "vite"

const root = fileURLToPath(new URL("../../", import.meta.url))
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

export async function host(t) {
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

// Only the disposable browser worker receives the proposal and synthetic inputs.
export async function tryProposal(data) {
    const cleanup = []
    try {
        const { open, unexpected } = await host({ signal: AbortSignal.timeout(60_000), after: task => cleanup.push(task) })
        const page = await open()
        const matched = await page.evaluate(input => window.transformRuntime.tryProposal(input), data)
        assert.equal(unexpected.length, 0)
        return matched
    } finally {
        for (const task of cleanup.reverse()) await task()
    }
}
