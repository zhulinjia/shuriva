import { fork } from "node:child_process"
import { once } from "node:events"
import { readdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { chromium } from "playwright-core"

const dir = fileURLToPath(new URL(".", import.meta.url))
const requested = new Set(process.argv.slice(2))
const files = (await readdir(dir)).filter((f) => f.endsWith(".browser.js"))
const cases = files.filter((f) => !requested.size || requested.has(f.replace(".browser.js", "")))
if (!cases.length || (requested.size && cases.length !== requested.size)) throw new Error("Unknown browser scenario")

for (const file of cases) {
    test(file, { timeout: 180_000 }, async (t) => {
        const data = await mkdtemp(join(tmpdir(), "shuriva-browser-"))
        const fixture = fork(join(dir, "browser-fixture.ts"), [], {
            execArgv: ["--import", "tsx"],
            env: { ...process.env, SHURIVA_BROWSER_FIXTURE_DIR: data, SHURIVA_BROWSER_FIXTURE_PORT: "0" },
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        })
        const exited = once(fixture, "exit")
        t.after(async () => {
            if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill()
            const force = setTimeout(() => fixture.kill("SIGKILL"), 5000).unref()
            try { await exited } finally { clearTimeout(force); await rm(data, { recursive: true, force: true }) }
        })
        const origin = await Promise.race([
            once(fixture, "message", { signal: AbortSignal.timeout(20_000) }).then(([message]) => message.origin),
            exited.then(() => { throw new Error("Browser fixture stopped during startup") }),
        ])
        const browser = await chromium.launch({
            channel: process.env.SHURIVA_BROWSER_CHANNEL || "chrome",
            executablePath: process.env.SHURIVA_BROWSER_EXECUTABLE,
        })
        const stop = () => { void browser.close() }
        t.signal.addEventListener("abort", stop, { once: true })
        try {
            const page = await browser.newPage()
            const { default: scenario } = await import(new URL(file, import.meta.url))
            await scenario(page, origin)
        } finally {
            t.signal.removeEventListener("abort", stop)
            await browser.close()
        }
    })
}
