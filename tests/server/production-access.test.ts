import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import Database from "better-sqlite3"
import { createApp, frontendAssets, FrontendAssetsError } from "../../server/app.js"
import { AdminAccountChange } from "../../server/auth/admin-account.js"
import { SessionService } from "../../server/auth/session.js"
import { AuthStore } from "../../server/auth/store.js"
import { readServerAccess, ServerAccessError } from "../../server/config/access.js"
import { modelLimits, ModelConfigError } from "../../server/config/model-limits.js"
import { createStorage } from "../../server/storage.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const origin = "https://workspace.example.com:8443"
const production = { SHURIVA_PRODUCTION: "1", SHURIVA_ORIGIN: origin, SHURIVA_SECURE_COOKIE: "true" }
const revoke = "/api/auth/revoke-others"

test("invalid deployment settings fail before server startup can upgrade a v10 instance", async t => {
    const { directory } = await createFixture(t)
    const target = join(directory, "offline-v10")
    const storage = createStorage(target)
    const database = storage.db.name
    try {
        storage.db.exec("DROP INDEX audit_by_date; DROP TABLE ai_daily_usage; PRAGMA user_version=10")
    } finally { storage.close() }
    const snapshot = () => readdirSync(target).sort().map(file => ({
        file, digest: createHash("sha256").update(readFileSync(join(target, file))).digest("hex"),
    }))
    const before = snapshot()
    const main = fileURLToPath(new URL("../../server/main.ts", import.meta.url))
    for (const [name, value] of [
        ["SHURIVA_ORIGIN", "http://private.invalid"], ["SHURIVA_AI_DAILY_REQUESTS", ""],
        ["SHURIVA_AI_ALLOWED_ORIGINS", "https://private.invalid/path"],
        ["SHURIVA_AI_TOOL_CALLS", "private.invalid"],
    ] as const) {
        writeFileSync(join(directory, ".env"), name + "=" + value + "\n")
        const env: NodeJS.ProcessEnv = {
            PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
            SHURIVA_DATA_DIR: target, SHURIVA_PORT: "0", ...production,
        }
        delete env[name]
        const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), main], {
            env, cwd: directory, windowsHide: true, encoding: "utf8", timeout: 30_000,
        })
        assert.equal(child.error, undefined)
        assert.equal(child.status, 1)
        assert.ok(child.stderr.includes(name), child.stderr)
        assert.doesNotMatch(child.stderr, /private\.invalid/)
        assert.deepEqual(snapshot(), before)
    }
    const db = new Database(database, { readonly: true, fileMustExist: true })
    try {
        assert.equal(db.pragma("user_version", { simple: true }), 10)
        assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ai_daily_usage'").get(), undefined)
    } finally { db.close() }
})

test("static frontend preflight rejects missing, empty and non-file entry points", async t => {
    const { directory } = await createFixture(t)
    const check = () => frontendAssets(directory)
    assert.throws(check, FrontendAssetsError)
    writeFileSync(join(directory, "index.html"), "")
    assert.throws(check, FrontendAssetsError)
    writeFileSync(join(directory, "index.html"), "<!doctype html>")
    assert.equal(check(), directory)
    const nested = join(directory, "nested")
    mkdirSync(join(nested, "index.html"), { recursive: true })
    assert.throws(() => frontendAssets(nested), FrontendAssetsError)
})

function useProduction(t: TestContext) {
    for (const [name, value] of Object.entries(production)) {
        const before = process.env[name]
        process.env[name] = value
        t.after(() => {
            if (before === undefined) delete process.env[name]
            else process.env[name] = before
        })
    }
}

test("production rejects ambiguous modes, noncanonical origins, insecure cookies and an uninitialized administrator", async t => {
    const { storage } = await createFixture(t)
    assert.deepEqual(readServerAccess(storage, {}), { production: false, allowedOrigin: undefined, secureCookie: false })
    assert.deepEqual(readServerAccess(storage, { SHURIVA_PRODUCTION: "0", SHURIVA_ORIGIN: "http://localhost" }),
        { production: false, allowedOrigin: "http://localhost", secureCookie: false })
    assert.throws(() => readServerAccess(storage, { ...production, SHURIVA_PRODUCTION: "yes" }), /SHURIVA_PRODUCTION/)
    for (const value of [undefined, "", "http://workspace.example.com", "https://*.example.com", origin + "/",
        origin + "/path", origin + "?test", origin + "#fragment", "https://user:sample@example.com", "https://a.test,b.test"]) {
        assert.throws(() => readServerAccess(storage, { ...production, SHURIVA_ORIGIN: value }),
            error => error instanceof ServerAccessError && error.message.includes("SHURIVA_ORIGIN") && !error.message.includes("sample"))
    }
    for (const value of [undefined, "false", "1"]) {
        assert.throws(() => readServerAccess(storage, { ...production, SHURIVA_SECURE_COOKIE: value }), /SHURIVA_SECURE_COOKIE/)
    }
    assert.deepEqual(readServerAccess(storage, production), { production: true, allowedOrigin: origin, secureCookie: true })
    storage.db.prepare("DELETE FROM admin").run()
    useProduction(t)
    await assert.rejects(createApp(storage), /pnpm admin/)
})

test("model allowlists accept a list of exact HTTPS origins without sharing the browser origin", () => {
    assert.deepEqual(modelLimits({ SHURIVA_AI_ALLOWED_ORIGINS: "https://example.com, " + origin }).allowedOrigins,
        ["https://example.com", origin])
    assert.deepEqual(modelLimits({ SHURIVA_AI_ALLOWED_ORIGINS: "" }).allowedOrigins, [])
    assert.equal(modelLimits({ SHURIVA_ORIGIN: origin }).allowedOrigins, undefined)
    for (const value of ["https://*.example.com", "http://example.com", origin + "/api", origin + ",", origin + "#hash"]) {
        assert.throws(() => modelLimits({ SHURIVA_AI_ALLOWED_ORIGINS: value }), ModelConfigError)
    }
})

test("production accepts two-character passwords, sets a secure cookie and requires the configured origin for mutations", async t => {
    const { storage } = await createFixture(t)
    const input = { username: "admin", password: "密😀" }
    await new AdminAccountChange(new AuthStore(storage.db), true).save(input.username, input.password)
    useProduction(t)
    const app = await createApp(storage)
    try {
        const headers = { "x-shuriva-request": "1", origin }
        const login = (headers: Record<string, string>) => app.inject({ method: "POST", url: "/api/auth/login", headers, payload: input })
        assert.equal((await login({ "x-shuriva-request": "1" })).statusCode, 403)
        assert.equal((await login({ ...headers, origin: "http://workspace.example.com:8443" })).statusCode, 403)
        assert.equal((await login({ origin })).statusCode, 403)
        const response = await login(headers)
        assert.equal(response.statusCode, 200)
        const cookie = response.cookies[0]!
        assert.ok(cookie.secure && cookie.httpOnly)
        assert.equal(cookie.sameSite, "Strict")
        const cookies = { [cookie.name]: cookie.value }
        assert.equal((await app.inject({ method: "GET", url: "/api/auth/session", cookies })).statusCode, 200)
        assert.equal((await app.inject({ method: "POST", url: revoke, cookies, headers: { "x-shuriva-request": "1" } })).statusCode, 403)
        assert.equal((await app.inject({ method: "POST", url: revoke, cookies, headers })).statusCode, 200)
    } finally {
        await app.close()
    }
})

test("revoke-others affects only other live sessions, checks the caller under lock and returns only a count", async t => {
    const { app, storage, login } = await createFixture(t)
    const current = await login()
    const peer = await login()
    const another = await login()
    const session = (cookie: string) => app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } })
    const post = (cookie: string) => app.inject({ method: "POST", url: revoke, headers: { ...WRITE_HEADERS, cookie } })
    assert.equal((await app.inject({ method: "POST", url: revoke, headers: WRITE_HEADERS })).statusCode, 401)
    assert.equal((await app.inject({
        method: "POST", url: revoke, headers: { ...WRITE_HEADERS, cookie: current }, payload: { session: "ignored" },
    })).statusCode, 400)
    assert.equal((await session(peer)).statusCode, 200)
    storage.db.prepare("INSERT INTO sessions(token_hash, expires_at) VALUES (?, ?)").run("expired", Date.now() - 1)
    const response = await post(current)
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { revoked: 2 })
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal((await session(peer)).statusCode, 401)
    assert.equal((await session(another)).statusCode, 401)
    assert.equal((await session(current)).statusCode, 200)
    assert.deepEqual((await post(current)).json(), { revoked: 0 })

    const later = await login()
    const sessions = new SessionService(new AuthStore(storage.db))
    assert.throws(() => sessions.revokeOthers(peer.split("=")[1]), { code: "unauthorized" })
    assert.equal((await post(peer)).statusCode, 401)
    assert.equal((await session(later)).statusCode, 200)
    assert.equal((await session(current)).statusCode, 200)
})
