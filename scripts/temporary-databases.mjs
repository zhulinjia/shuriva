import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import mysql from "mysql2/promise"
import { Client } from "pg"

const host = "127.0.0.1"
const windows = process.platform === "win32"
const password = () => randomBytes(24).toString("hex")
const binary = (bin, name) => resolve(bin, windows ? name + ".exe" : name)

export function temporaryDirectory(resources) {
    const parent = realpathSync(tmpdir())
    const root = mkdtempSync(join(parent, "shuriva-live-db-"))
    resources.defer(() => {
        assert.equal(realpathSync(root), root)
        assert.equal(dirname(root), parent)
        rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 100 })
    })
    return root
}

async function freePort() {
    const socket = createServer().listen(0, host)
    await once(socket, "listening")
    const { port } = socket.address()
    await socket[Symbol.asyncDispose]()
    return port
}

function initialize(cwd, command, args) {
    // MySQL generates a temporary root password on stderr. Never relay child output.
    execFileSync(command, args, { cwd, windowsHide: true, stdio: "ignore", timeout: 90_000 })
}

async function start(resources, cwd, command, args, pidFile, ready, shutdown) {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] })
    let output = ""
    child.stderr.setEncoding("utf8").on("data", (chunk) => { output = (output + chunk).slice(-8192) })
    await once(child, "spawn")
    const exited = once(child, "exit")
    const running = () => child.exitCode === null && child.signalCode === null
    const ownsPid = () => {
        try {
            return Number(readFileSync(pidFile, "utf8").split("\n")[0]) === child.pid
        } catch (error) {
            if (error.code === "ENOENT") return false
            throw error
        }
    }
    resources.defer(async () => {
        if (!running()) return
        try {
            if (ownsPid()) {
                await shutdown()
                await Promise.race([exited, delay(10_000, undefined, { ref: false })])
            }
        } finally {
            if (running()) child.kill()
            await exited
        }
    })
    const deadline = Date.now() + 60_000
    while (running() && !output.includes(ready) && Date.now() < deadline) await delay(100)
    assert.ok(running() && output.includes(ready), `Startup failed: ${command} (${child.exitCode ?? "timeout"})`)
    assert.ok(ownsPid(), "Unexpected database server PID")
}

export async function startPostgres(resources, root, bin) {
    const data = join(root, "postgresql")
    const file = join(root, "pg-password")
    const adminPassword = password()
    writeFileSync(file, adminPassword + "\n", { mode: 0o600, flag: "wx" })
    initialize(root, binary(bin, "initdb"), [
        "-D", data, "-U", "postgres", "--auth=scram-sha-256", "--no-locale", "-E", "UTF8", "--pwfile=" + file,
    ])
    unlinkSync(file)
    const port = await freePort()
    await start(resources, root, binary(bin, "postgres"), [
        "-D", data, "-h", host, "-p", String(port), "-c", "unix_socket_directories=",
    ], join(data, "postmaster.pid"), "ready to accept connections", () => {
        initialize(root, binary(bin, "pg_ctl"), ["stop", "-D", data, "-m", "fast", "-w", "-t", "15"])
    })
    const config = { host, port, database: "postgres", ssl: false }
    const admin = new Client({ ...config, user: "postgres", password: adminPassword, connectionTimeoutMillis: 5000 })
    await admin.connect()
    resources.defer(() => admin.end())
    const { rows: [server] } = await admin.query(`SELECT current_setting('data_directory') AS directory,
        current_setting('server_version') AS version, inet_server_addr() AS host, inet_server_port() AS port`)
    assert.equal(realpathSync(server.directory), realpathSync(data))
    assert.equal(server.host, host)
    assert.equal(server.port, port)
    console.log("PostgreSQL", server.version)

    const reader = { ...config, user: "reader", password: password() }
    await createReader(admin, `CREATE ROLE reader LOGIN PASSWORD '${reader.password}'`)
    await admin.query("REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC")
    await admin.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
    return { admin, config: { ...reader, schema: "public" } }
}

export async function startMysql(resources, root, bin) {
    const command = binary(bin, "mysqld")
    const data = join(root, "mysql")
    const file = join(root, "mysql-init.sql")
    const pid = join(root, "mysql.pid")
    const args = [
        "--no-defaults", "--console", ...(windows ? ["--no-monitor"] : []), "--basedir=" + resolve(bin, ".."),
        "--datadir=" + data, "--tmpdir=" + root, "--bind-address=" + host, "--mysqlx=OFF", "--skip-log-bin", "--secure-file-priv=NULL",
    ]
    initialize(root, command, [...args, "--initialize"])
    const adminPassword = password()
    writeFileSync(file, `ALTER USER 'root'@'localhost' IDENTIFIED BY '${adminPassword}';\n`, { mode: 0o600, flag: "wx" })
    const port = await freePort()
    let admin
    let verified = false
    await start(resources, root, command, [
        ...args, "--init-file=" + file, "--pid-file=" + pid, "--port=" + port, "--socket=" + join(root, "mysql.sock"),
    ], pid, "ready for connections", async () => {
        try {
            if (verified) await admin.query("SHUTDOWN")
        } finally {
            await admin?.end()
        }
    })
    unlinkSync(file)
    admin = await mysql.createConnection({ host, port, user: "root", password: adminPassword, connectTimeout: 5000 })
    const [[server]] = await admin.query(`SELECT @@datadir AS directory, @@version AS version, @@port AS port,
        @@bind_address AS host, @@log_bin AS binlog, @@secure_file_priv AS file_access`)
    assert.equal(realpathSync(server.directory), realpathSync(data))
    assert.equal(server.host, host)
    assert.equal(server.port, port)
    assert.equal(server.binlog, 0)
    // MySQL 26.7 reports the disabled value as the string "NULL".
    assert.ok(server.file_access === null || server.file_access === "NULL")
    verified = true
    console.log("MySQL", server.version)

    const reader = { host, port, user: "reader", password: password(), database: "acceptance", ssl: false }
    await admin.query("CREATE DATABASE acceptance")
    await admin.query("USE acceptance")
    await createReader(admin, `CREATE USER 'reader'@'127.0.0.1' IDENTIFIED BY '${reader.password}'`)
    return { admin, config: reader }
}

// Called only with a disposable, loopback-only server created by this module.
export async function rotateTemporaryReader({ admin, config }) {
    const next = password()
    await createReader(admin, config.schema
        ? `ALTER ROLE reader PASSWORD '${next}'`
        : `ALTER USER 'reader'@'127.0.0.1' IDENTIFIED BY '${next}'`)
    config.password = next
}

async function createReader(admin, statement) {
    try {
        await admin.query(statement)
    } catch (error) {
        // Driver errors may include the generated password.
        throw new Error("Could not configure temporary reader: " + error.code)
    }
}
