import assert from "node:assert/strict"
import { resolve } from "node:path"
import test from "node:test"
import { createServer, isFileLoadingAllowed, normalizePath, resolveConfig } from "vite"
import { createFixture, TEST_PASSWORD, TEST_USERNAME } from "./fixture.js"

test("the Vite API proxy preserves same-origin login and rejects other origins", async (t) => {
    const { app } = await createFixture(t)
    const upstream = await app.listen({ host: "127.0.0.1", port: 0 })
    const options = { envDir: false, publicDir: false } as const
    const config = await resolveConfig({ ...options, configFile: "vite.config.ts" }, "serve")
    const proxy = config.server.proxy?.["/api"]
    assert.ok(proxy)
    // Only replace the destination. Vite handles string and object proxy options differently.
    const vite = await createServer({
        ...options,
        configFile: false,
        appType: "custom",
        optimizeDeps: { noDiscovery: true },
        server: {
            host: "127.0.0.1", port: 0, watch: null, hmr: false,
            proxy: { "/api": typeof proxy === "string" ? upstream : { ...proxy, target: upstream } },
        },
    })
    t.after(() => vite.close())
    await vite.listen()
    const address = vite.httpServer?.address()
    assert.ok(address && typeof address === "object")
    const origin = `http://127.0.0.1:${address.port}`
    const login = (requestOrigin: string) => fetch(origin + "/api/auth/login", {
        method: "POST",
        headers: { origin: requestOrigin, "content-type": "application/json", "x-shuriva-request": "1" },
        body: JSON.stringify({ username: TEST_USERNAME, password: TEST_PASSWORD }),
    })
    const rejected = await login("https://other.example")
    assert.equal(rejected.status, 403)
    assert.equal(rejected.headers.has("set-cookie"), false)
    const accepted = await login(origin)
    assert.equal(accepted.status, 200)
    const cookie = accepted.headers.get("set-cookie")?.split(";")[0]
    assert.ok(cookie)
    const session = await fetch(origin + "/api/auth/session", { headers: { cookie } })
    assert.equal(session.status, 200)
    assert.deepEqual(await session.json(), { username: TEST_USERNAME })
})

test("development file policy keeps instance and backup files private and retains Vite exclusions", async () => {
    // Match fictional paths against the resolved policy without serving or reading any files.
    const options = { envDir: false, publicDir: false } as const
    const defaults = await resolveConfig({ ...options, configFile: false }, "serve")
    const config = await resolveConfig({ ...options, configFile: "vite.config.ts" }, "serve")
    for (const pattern of defaults.server.fs.deny) {
        assert.ok(config.server.fs.deny.includes(pattern), "Missing default exclusion: " + pattern)
    }
    const allowed = (name: string) => isFileLoadingAllowed(config, normalizePath(resolve(config.root, name)))
    assert.equal(allowed("src/main.tsx"), true)
    for (const name of [
        ".shuriva/record.json", ".shuriva/file-sources/orders.sqlite", "custom/master.key", "custom/api-cache/instance/lease",
        "custom/shuriva.sqlite-wal", "custom/shuriva.sqlite-shm", "orders.db", "orders.sqlite3-journal",
        ".backup/archive.tar", "backups/legacy/admin.json", "dumps/report.csv", "private.sql.gz",
    ]) {
        assert.equal(allowed(name), false, name)
    }
})
