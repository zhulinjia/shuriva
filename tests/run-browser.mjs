import { fork } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { readdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { BrowserFailure } from "./fixtures/browser-diagnostics.js"

const dir = fileURLToPath(new URL(".", import.meta.url))
const requested = new Set(process.argv.slice(2))
const files = (await readdir(dir)).filter((f) => f.endsWith(".browser.js"))
const cases = files.filter((f) => !requested.size || requested.has(f.replace(".browser.js", "")))
if (!cases.length || (requested.size && cases.length !== requested.size)) throw new Error("Unknown browser scenario")
for (const entry of ["dist/index.html", "dist-server/server/app.js"]) {
    if (!existsSync(join(dir, "..", entry))) throw new Error("缺少 " + entry + "，请先运行 pnpm build:app")
}

for (const file of cases) {
    test(file, { timeout: 180_000 }, async (t) => {
        const timing = { scenario: file, setupMs: 0, scenarioMs: 0, cleanupMs: 0 }
        let phase = "setup"
        let start = performance.now()
        function advance(next) {
            const now = performance.now()
            timing[phase + "Ms"] = Math.round(now - start)
            start = now
            phase = next
        }
        const resources = new AsyncDisposableStack()
        let fixtureLog = ""
        t.after(async () => {
            advance("cleanup")
            try {
                await resources.disposeAsync()
            } catch (error) {
                throw new BrowserFailure(file, phase, error, fixtureLog)
            } finally {
                advance("done")
                if (process.env.SHURIVA_BROWSER_TIMING === "1") t.diagnostic("browser-timing " + JSON.stringify(timing))
            }
        })
        try {
            const data = await mkdtemp(join(tmpdir(), "shuriva-browser-"))
            resources.defer(() => rm(data, { recursive: true, force: true }))
            const fixture = fork(join(dir, "browser-fixture.ts"), [], {
                execArgv: ["--import", "tsx", "--import", new URL("./fixtures/compiled-server.mjs", import.meta.url).href],
                env: { ...process.env, SHURIVA_BROWSER_FIXTURE_DIR: data, SHURIVA_BROWSER_SCENARIO: file },
                stdio: ["ignore", "ignore", "pipe", "ipc"],
            })
            fixture.stderr.setEncoding("utf8").on("data", chunk => { fixtureLog = (fixtureLog + chunk).slice(-8192) })
            // Wait for stderr to drain before projecting a failed fixture's assertion site.
            const exited = once(fixture, "close")
            const stopped = exited.then(() => { throw new Error("Fixture exited before the scenario completed") })
            resources.defer(() => closeFixture(fixture, exited))
            const origin = await Promise.race([
                once(fixture, "message", { signal: AbortSignal.timeout(20_000) }).then(([message]) => message.origin),
                stopped,
            ])
            const browser = await chromium.launch({
                channel: process.env.SHURIVA_BROWSER_CHANNEL || "chrome",
                executablePath: process.env.SHURIVA_BROWSER_EXECUTABLE,
            })
            const stop = () => { void browser.close() }
            t.signal.addEventListener("abort", stop, { once: true })
            resources.defer(async () => {
                t.signal.removeEventListener("abort", stop)
                await browser.close()
            })
            const page = await browser.newPage()
            const { default: scenario } = await import(new URL(file, import.meta.url))
            advance("scenario")
            await Promise.race([scenario(page, origin), stopped])
        } catch (error) {
            throw new BrowserFailure(file, phase, error, fixtureLog)
        }
    })
}

async function closeFixture(fixture, exited) {
    const requested = fixture.exitCode === null && fixture.signalCode === null && fixture.kill()
    let forced = false
    const force = setTimeout(() => { forced = fixture.kill("SIGKILL") }, 5000).unref()
    try {
        const [code, signal] = await exited
        // Windows can report code 1 for our own termination. Never excuse an earlier exit.
        const expected = signal === "SIGTERM" || signal === null && (code === 0 || process.platform === "win32" && code === 1)
        if (!requested || forced || !expected) throw new Error("Unexpected browser fixture exit")
    } finally { clearTimeout(force) }
}
