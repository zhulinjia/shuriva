import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { mkdirSync, renameSync, rmSync, existsSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import test from "node:test"
import { once } from "node:events"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import { fileDatasourcePath } from "../../server/datasources/files/snapshot.js"
import { SnapshotStaging } from "../../server/datasources/files/snapshot-staging.js"
import { createFixture } from "./fixture.js"
import { ServiceError } from "../../server/errors.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"

test("a busy catalog during discard releases the snapshot lease for the next recovery", async (t) => {
    const { storage, directory } = await createFixture(t)
    const blocker = new Database(storage.db.name)
    storage.db.pragma("busy_timeout = 0")
    const staging = new SnapshotStaging(join(directory, "stages"), { write: (work) => storage.db.transaction(work).immediate() })
    const stage = staging.reserve(join(directory, "destination.sqlite"))
    blocker.exec("BEGIN IMMEDIATE")
    try {
        assert.throws(() => stage.discard(), { code: "SQLITE_BUSY" })
    } finally {
        blocker.exec("ROLLBACK")
        blocker.close()
    }
    assert.equal(existsSync(stage.path), true)
    staging.recover(() => false)
    assert.equal(existsSync(stage.path), false)
    stage.discard()
})

test("SQLite registration resolves the path once and rejects nonabsolute storage without rewriting it", async (t) => {
    // Keep this fixture on the checkout drive so relative() cannot return an absolute path.
    const { storage, createSqliteFile } = await createFixture(t, process.cwd())
    const { sources } = createApplication(storage)
    const file = createSqliteFile("store", ["C"])
    const path = relative(process.cwd(), file)
    assert.equal(isAbsolute(path), false)
    const { id } = await sources.create({ name: "store", engine: "sqlite", config: { path } })
    const row = storage.db.prepare<[string], { encrypted_config: string }>("SELECT encrypted_config FROM datasources WHERE id=?").get(id)!
    assert.deepEqual(storage.open(row.encrypted_config), { path: realpathSync(file) })
    storage.db.prepare("UPDATE datasources SET encrypted_config=? WHERE id=?").run(storage.seal({ path }), id)
    await assert.rejects(
        sources.describe(id),
        (error: unknown) => error instanceof ServiceError && error.reason === "sqlite_invalid_path",
    )
    const after = storage.db.prepare<[string], { encrypted_config: string }>("SELECT encrypted_config FROM datasources WHERE id=?").get(id)!
    assert.deepEqual(storage.open(after.encrypted_config), { path })
})

test("bounded and stable SQLite queries resolve foreign keys using declared casing and reject nullable detail identities", async (t) => {
    // Test cleanup hooks run in registration order. Close file handles before fixture removal.
    let db: Database.Database | undefined
    t.after(() => db?.close())
    const { storage, createSqliteFile } = await createFixture(t)
    const { sources, workspaces } = createApplication(storage)
    const file = createSqliteFile("shop", [])
    db = new Database(file)
    db.exec(`CREATE TABLE Parents(Code INTEGER PRIMARY KEY);
        CREATE TABLE tickets(code TEXT PRIMARY KEY, qty INTEGER, parent INTEGER REFERENCES parents);
        INSERT INTO tickets VALUES(NULL,1,NULL),(NULL,1,NULL);
        INSERT INTO records VALUES(1,'D','x'),(2,'C','x'),(3,'B','x'),(4,'A','x')`)
    const { id } = await sources.create({ name: "shop", engine: "sqlite", config: { path: file } })
    const schema = await sources.describe(id)
    await sources.updateMetadata(id, { ...schema.preferences, access: testAccess(schema.tables) })
    const tickets = schema.tables.find(table => table.name === "tickets")!
    assert.equal(tickets.columns[0]?.nullable, true)
    assert.deepEqual(tickets.relations?.[0]?.mappings, [{ from: "parent", to: "Code" }])
    assert.equal(tickets.relations?.[0]?.toTable, "Parents")
    const q: WorkspaceQuery = {
        id: "q",
        datasourceId: id,
        table: "records",
        fields: ["id", "name"],
        limit: 2,
        offset: 0,
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id, name FROM records ORDER BY id ASC",
        identity: "id",
    }
    const first = await sources.execute(q)
    db.exec("CREATE INDEX records_sort ON records(status, id DESC)")
    const second = await sources.execute({ ...q, offset: 2 })
    assert.deepEqual(
        [...first, ...second].map((row) => row.id),
        [1, 2, 3, 4],
    )
    const detail = { ...q, table: "tickets", fields: ["code"], sql: "SELECT code FROM tickets", identity: undefined }
    await assert.rejects(
        workspaces.create({
            version: 2,
            title: "详情",
            description: "",
            queries: [detail],
            components: [
                { type: "table", id: "t", queryId: "q", title: "tickets" },
                { type: "detail", id: "detail", queryId: "q", title: "detail", rowFrom: { componentId: "t", keyField: "code" } },
            ],
        }),
        (error: unknown) => error instanceof ServiceError && error.reason === "workspace_invalid_row_binding",
    )
    db.prepare("UPDATE records SET name=? WHERE id=1").run("大".repeat(100000))
    await assert.rejects(sources.execute(q), (error: unknown) => error instanceof ServiceError && error.reason === "query_result_too_large")
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(sources.execute(q, "rows", { signal: controller.signal }))
})

test("file cleanup remains retriable after snapshot removal fails", async (t) => {
    const { storage } = await createFixture(t)
    const { fileImports, sources } = createApplication(storage)
    const file = { name: "data.csv", content: Buffer.from("id\n1\n").toString("base64") }
    const { id } = await fileImports.create({
        name: "data",
        files: [file],
        tables: [{ fileIndex: 0, sheet: "data", table: "data", mode: "add" }],
    })
    const path = fileDatasourcePath(storage, id)
    renameSync(path, path + ".saved")
    mkdirSync(path)
    await assert.rejects(sources.remove(id))
    assert.equal(sources.getPublic(id), null)
    assert.ok(storage.db.prepare("SELECT 1 FROM file_source_cleanup WHERE id=?").get(id))
    rmSync(path, { recursive: true })
    renameSync(path + ".saved", path)
    const restarted = createApplication(storage)
    assert.equal(existsSync(path), false)
    assert.equal(storage.db.prepare("SELECT 1 FROM file_source_cleanup WHERE id=?").get(id), undefined)
    await restarted.sources.close()
})

test("cancelled remote acquisitions release the late lease and active transactions discard their connection", async () => {
    const { withReadTransaction } = await import("../../server/datasources/adapters/connection.js")
    const releases: boolean[] = []
    let connect!: (connection: object) => void
    const pending = new Promise<object>((resolve) => {
        connect = resolve
    })
    const controller = new AbortController()
    const query = withReadTransaction(
        () => pending,
        async () => {},
        async () => {},
        (_, broken) => releases.push(broken),
        async () => 1,
        controller.signal,
    )
    controller.abort()
    await assert.rejects(query, ServiceError)
    connect({})
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(releases, [false])

    const active = new AbortController()
    let signalStarted!: () => void
    const started = new Promise<void>((resolve) => {
        signalStarted = resolve
    })
    let finish!: () => void
    const operation = withReadTransaction(
        async () => ({}),
        async () => {},
        async () => {},
        (_, broken) => releases.push(broken),
        () => {
            signalStarted()
            return new Promise<void>((resolve) => {
                finish = resolve
            })
        },
        active.signal,
    )
    await started
    active.abort()
    await assert.rejects(operation, ServiceError)
    finish()
    assert.deepEqual(releases, [false, true])
})

test("restart reclaims abandoned uploads and unpublished catalog entries while another process holds its stage", async (t) => {
    const { storage } = await createFixture(t)
    const { fork } = await import("node:child_process")
    const { readdirSync } = await import("node:fs")
    const { randomUUID } = await import("node:crypto")
    const { storagePaths } = await import("../../server/storage-paths.js")
    const directory = storagePaths(storage.dataDir).snapshotsDir
    const child = (phase: string) =>
        fork(new URL("./fixtures/snapshot-interruption.ts", import.meta.url), [storage.dataDir, randomUUID(), phase], {
            execArgv: ["--import", "tsx"],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        })

    const prepared = child("prepared")
    t.after(() => {
        prepared.kill("SIGKILL")
    })
    assert.deepEqual(await once(prepared, "message"), ["prepared", undefined])
    const artifacts = readdirSync(directory)
    assert.equal(artifacts.length, 1)
    assert.match(artifacts[0]!, /\.stage$/)
    createApplication(storage)
    assert.deepEqual(readdirSync(directory), artifacts)
    const died = once(prepared, "exit")
    prepared.kill("SIGKILL")
    await died
    createApplication(storage)
    assert.deepEqual(readdirSync(directory), [])

    const published = child("published")
    assert.deepEqual(await once(published, "exit"), process.platform === "win32" ? [1, null] : [null, "SIGKILL"])
    assert.ok(readdirSync(directory).some((name) => name.endsWith(".sqlite")))
    assert.equal(storage.db.prepare("SELECT COUNT(*) FROM datasources").pluck().get(), 0)
    createApplication(storage)
    assert.deepEqual(readdirSync(directory), [])
})

test("driver row values retain exact integers, dates and JSON within the cumulative encoded result budget", async () => {
    const { ResultBuffer } = await import("../../server/datasources/result-rows.js")
    const buffer = new ResultBuffer()
    buffer.append({
        id: 9007199254740993n,
        attachment: Buffer.from([1, 42, 255]),
        date: "2026-12-12",
        timestamp: new Date("2026-12-12T08:00:00.000Z"),
        payload: { tags: ["a", null] },
    })
    assert.deepEqual(
        { ...buffer.rows[0] },
        {
            id: "9007199254740993",
            attachment: "[二进制 · 3 字节]",
            date: "2026-12-12",
            timestamp: "2026-12-12T08:00:00.000Z",
            payload: { tags: ["a", null] },
        },
    )
    const text = "a".repeat(230_000)
    for (let i = 0; i < 9; i++) buffer.append({ text })
    assert.throws(
        () => buffer.append({ text }),
        (error: unknown) => error instanceof ServiceError && error.reason === "query_result_too_large",
    )
    buffer.append({ id: 1 })
    assert.deepEqual({ ...buffer.rows.at(-1) }, { id: 1 })
})
