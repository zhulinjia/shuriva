import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

assert.equal(process.platform, "linux", "Container acceptance requires a Linux Docker host with Compose v2 and util-linux script.")
const cwd = fileURLToPath(new URL("../", import.meta.url))
const { version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
const project = "shuriva-check-" + randomUUID()
const image = project + ":" + version
const scratch = mkdtempSync(join(tmpdir(), project + "-"))
const override = join(scratch, "compose.json")
const env = {
    PATH: process.env.PATH, HOME: scratch, DOCKER_HOST: "unix:///var/run/docker.sock",
    COMPOSE_FILE: join(cwd, "compose.yaml") + ":" + override, COMPOSE_PROJECT_NAME: project,
    COMPOSE_DISABLE_ENV_FILE: "true", COMPOSE_ENV_FILES: join(scratch, "empty.env"), SHURIVA_PORT: "0",
}
const production = {
    SHURIVA_PRODUCTION: "1", SHURIVA_ORIGIN: "https://workspace.example.test", SHURIVA_SECURE_COOKIE: "true",
    SHURIVA_AI_ALLOWED_ORIGINS: "", SHURIVA_AI_DAILY_REQUESTS: "0", SHURIVA_AI_DAILY_TOKENS: "0",
}
const service = "shuriva"
const source = "/data/instance"
const restored = "/data/restored"
const username = "acceptance"
const backup = "dist-server/server/operations/backup.js"

function docker(...args) {
    return execFileSync("docker", args, { cwd, env, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "inherit"] }).trim()
}
const compose = (...args) => docker("compose", ...args)
const run = (...args) => compose("run", "--rm", "--pull", "never", "--no-deps", "-T", service, "node", ...args)

function configure(directory) {
    writeFileSync(override, JSON.stringify({
        services: { shuriva: { image, volumes: ["check-backup:/backups"], environment: { SHURIVA_DATA_DIR: directory } } },
        volumes: { "check-backup": {} },
    }))
    const config = JSON.parse(compose("config", "--format", "json"))
    assert.equal(config.name, project)
    assert.deepEqual(Object.keys(config.services), [service])
    const app = config.services.shuriva
    assert.equal(app.image, image)
    assert.equal(app.environment.SHURIVA_DATA_DIR, directory)
    assert.equal(app.ports.length, 1)
    assert.equal(app.ports[0].host_ip, "127.0.0.1")
    assert.equal(Number(app.ports[0].published || 0), 0)
    assert.deepEqual(app.volumes.map(v => [v.type, v.source, v.target]).sort(), [
        ["volume", "check-backup", "/backups"], ["volume", "shuriva-data", "/data"],
    ])
    assert.deepEqual(Object.keys(config.volumes).sort(), ["check-backup", "shuriva-data"])
    for (const [key, volume] of Object.entries(config.volumes)) {
        assert.equal(volume.name, project + "_" + key)
        assert.ok(!volume.external && !volume.driver && !volume.driver_opts)
    }
    assert.deepEqual(Object.keys(config.networks), ["default"])
    assert.equal(config.networks.default.name, project + "_default")
    assert.ok(!config.networks.default.external)
}

function requireFreshProject() {
    const label = "label=com.docker.compose.project=" + project
    assert.equal(docker("ps", "-aq", "--filter", label), "")
    assert.equal(docker("volume", "ls", "-q", "--filter", "name=" + project), "")
    assert.equal(docker("network", "ls", "-q", "--filter", "name=" + project), "")
    assert.equal(docker("image", "ls", "-q", image), "")
}

// Exercise the actual interactive CLI. Keep the one-off password out of argv,
// the environment, terminal logs and command failure diagnostics.
function initialize() {
    const password = randomBytes(24).toString("hex")
    const command = "docker compose run --rm --pull never --no-deps shuriva node dist-server/server/admin.js"
    const prompts = [["Administrator username: ", username], ["Password (at least 2 characters): ", password], ["Confirm password: ", password]]
    return new Promise((resolve, reject) => {
        const terminal = spawn("script", ["-qefc", command, "/dev/null"], { cwd, env, timeout: 60_000 })
        terminal.on("error", reject)
        terminal.stderr.resume()
        let output = ""
        terminal.stdout.on("data", chunk => {
            output += chunk
            if (prompts.length && output.includes(prompts[0][0])) {
                output = ""
                terminal.stdin.write(prompts.shift()[1] + "\r")
            }
        })
        terminal.on("close", code => {
            if (code !== 0 || prompts.length || !output.includes("Administrator credentials saved.")) {
                reject(new Error("Container administrator initialization failed"))
            } else resolve(password)
        })
    })
}

function endpoint() {
    const address = compose("port", service, "3000")
    assert.match(address, /^127\.0\.0\.1:[1-9]\d*$/)
    return "http://" + address
}
const request = (url, options) => fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) })

async function beforeInitialization() {
    compose("up", "-d", "--no-build", "--pull", "never", service)
    const base = endpoint()
    for (let i = 0; i < 60; i++) {
        const live = await request(base + "/health/live").catch(() => undefined)
        if (live?.status === 200) {
            assert.deepEqual(await live.json(), { status: "ok" })
            assert.equal((await request(base + "/health/ready")).status, 503)
            compose("stop", service)
            return
        }
        await delay(500)
    }
    throw new Error("Uninitialized service did not start")
}

function inspect(directory) {
    const report = JSON.parse(run("dist-server/server/operations/inspect.js", directory))
    assert.equal(report.release, version)
    assert.equal(report.status, "ready")
    assert.equal(report.storage, report.requiredStorage)
}

async function verify(password, directory) {
    compose("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "90", service)
    compose("exec", "-T", service, "node", "scripts/health.mjs")
    assert.equal(compose("exec", "-T", service, "node", "-p", "process.env.SHURIVA_DATA_DIR"), directory)
    const base = endpoint()
    const headers = { "x-shuriva-request": "1", origin: production.SHURIVA_ORIGIN, "content-type": "application/json" }
    const login = await request(base + "/api/auth/login", { method: "POST", headers, body: JSON.stringify({ username, password }) })
    assert.equal(login.status, 200)
    const session = login.headers.get("set-cookie")
    assert.ok(session?.includes("; Secure"))
    const response = await request(base + "/api/instance/activity", { headers: { cookie: session.split(";")[0] } })
    assert.equal(response.status, 200)
    const activity = await response.json()
    assert.equal(activity.releaseVersion, version)
    assert.equal(activity.production, true)
    assert.equal(activity.restrictedOrigins, true)
    assert.equal(activity.usage.dailyRequests, 0)
    assert.equal(activity.usage.dailyTokens, 0)
    return activity.events.filter(event => event.kind === "login").length
}

async function exercise() {
    run("-e", `const fs=require("node:fs"), assert=require("node:assert/strict")
        assert.notEqual(process.getuid(),0)
        assert.ok(fs.existsSync("dist-server/server/ai/prompts/workspace-prompt.md"))
        for(const key of Object.keys(${JSON.stringify(production)})) assert.equal(process.env[key],undefined)`)
    await beforeInitialization()
    Object.assign(env, production)
    const password = await initialize()
    inspect(source)
    await verify(password, source)
    compose("restart", service)
    const count = await verify(password, source)
    assert.ok(count >= 2)
    compose("stop", service)
    run(backup, "auto", source, "/backups", "--offline")
    run(backup, "check", "/backups", "24")
    const name = run("-p", "require('node:fs').readdirSync('/backups').join()")
    assert.match(name, /^shuriva-auto-[\w.-]+$/)
    run(backup, "restore", "/backups/" + name, restored, "--offline")
    inspect(restored)
    configure(restored)
    assert.equal(await verify(password, restored), count + 1)
    compose("stop", service)
    configure(source)
    assert.equal(await verify(password, source), count + 1)
}

let fresh = false
let built = false
try {
    writeFileSync(env.COMPOSE_ENV_FILES, "")
    configure(source)
    requireFreshProject()
    fresh = true
    execFileSync("docker", ["compose", "build", service], { cwd, env, timeout: 1_200_000, stdio: "inherit" })
    built = true
    await exercise()
} finally {
    try {
        if (fresh) compose("down", "--volumes")
        if (built) docker("image", "rm", "--no-prune", image)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}
console.log("Container acceptance passed for " + version)
