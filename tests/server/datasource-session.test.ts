import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import test, { type TestContext } from "node:test"
import { SessionService } from "../../server/auth/session.js"
import { AuthStore } from "../../server/auth/store.js"
import { CreateOperations } from "../../server/create-operation.js"
import { DatasourceCatalog } from "../../server/datasources/catalog.js"
import { storagePaths } from "../../server/storage-paths.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"
import { onNextSqliteProcess } from "./fixtures/sqlite-process.js"

const fileInput = {
    name: "Sales",
    files: [
        { name: "orders.csv", content: Buffer.from("customer\n1\n2\n").toString("base64") },
        { name: "customers.csv", content: Buffer.from("id\n1\n").toString("base64") },
    ],
    tables: ["orders", "customers"].map((table, fileIndex) => ({ fileIndex, sheet: table, table, mode: "add" })),
}

async function setup(t: TestContext) {
    const fixture = await createFixture(t)
    const { app, login, storage } = fixture
    const sessions = new SessionService(new AuthStore(storage.db))
    const catalog = new DatasourceCatalog(storage)
    // File imports parse in a thread, then build the staged snapshot in a separate process.
    async function revoke(method: "GET" | "PUT" | "POST", url: string, payload?: object, phase: "sqlite" | "snapshot" | "parser" | "import" = "sqlite") {
        const cookie = await login()
        const key = randomUUID()
        const started: string[] = []
        function onParser() {
            started.push("parser")
            if (phase === "parser") sessions.logout(cookie.split("=")[1])
        }
        if (phase === "parser" || phase === "import") process.once("worker", onParser)
        const kind = phase === "import" ? "snapshot" : phase
        const stop = kind === "parser" ? undefined : onNextSqliteProcess(kind, () => {
            started.push(kind)
            sessions.logout(cookie.split("=")[1])
        })
        try {
            const headers = { ...WRITE_HEADERS, cookie, "idempotency-key": key }
            const response = await app.inject({ method, url, headers, payload })
            assert.deepEqual(started, phase === "import" ? ["parser", "snapshot"] : [phase], response.body)
            assert.equal(response.statusCode, 401, response.body)
            assert.doesNotMatch(response.body, /"rows"|"tables"|"preferences"|"matchedRows"|"duplicateExamples"/)
            assert.equal(storage.db.prepare("SELECT 1 FROM create_receipts WHERE operation_key = ?").get(key), undefined)
        } finally {
            process.off("worker", onParser)
            stop?.()
        }
    }
    return { ...fixture, catalog, revoke }
}

test("revoked data source requests withhold schema and cannot register or change AI visibility", async (t) => {
    const { createSqliteFile, createSource, login, catalog, revoke } = await setup(t)
    const path = createSqliteFile("source", ["private"])
    await revoke("POST", "/api/datasources", { name: "source", engine: "sqlite", config: { path } })
    assert.deepEqual(catalog.list(), [])
    const id = await createSource(await login(), "source", path)
    const base = "/api/datasources/" + id
    await revoke("GET", base + "/schema")
    await revoke("PUT", base + "/metadata", { ...emptyDatasourcePreferences(), revision: 1 })
    assert.equal(catalog.getScope(id)?.revision, 1)
})

test("the retired SQLite path endpoint cannot replace a registered source", async t => {
    const { app, createSqliteFile, createSource, login, catalog } = await setup(t)
    const cookie = await login()
    const id = await createSource(cookie, "source", createSqliteFile("source", ["original"]))
    const original = catalog.requireSource(id).config
    const response = await app.inject({
        method: "PUT", url: "/api/datasources/" + id + "/sqlite-path", headers: { ...WRITE_HEADERS, cookie },
        payload: { path: createSqliteFile("other", ["different"]) },
    })
    assert.equal(response.statusCode, 404)
    assert.deepEqual(catalog.requireSource(id).config, original)
})

test("logout withholds file previews and discards unpublished new and replacement snapshots", async (t) => {
    const { app, login, storage, catalog, revoke } = await setup(t)
    const { snapshotsDir } = storagePaths(storage.dataDir)
    await revoke("POST", "/api/file-import/preview", { files: fileInput.files }, "parser")
    await revoke("POST", "/api/file-import", fileInput, "import")
    assert.deepEqual(catalog.list(), [])
    assert.deepEqual(readdirSync(snapshotsDir), [])
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const created = await app.inject({ method: "POST", url: "/api/file-import", headers, payload: fileInput })
    assert.equal(created.statusCode, 201, created.body)
    const { id } = created.json<{ id: string }>()
    const fileSchema = (await app.inject({ method: "GET", headers, url: "/api/datasources/" + id + "/schema" })).json()
    const granted = await app.inject({ method: "PUT", headers, url: "/api/datasources/" + id + "/metadata", payload: { ...fileSchema.preferences, access: testAccess(fileSchema.tables), expectedFileRevision: fileSchema.fileRevision } })
    assert.equal(granted.statusCode, 200, granted.body)
    const base = "/api/datasources/" + id
    await revoke("POST", base + "/file-relations/preview", {
        fromTable: "orders", toTable: "customers", mappings: [{ from: "customer", to: "id" }],
    }, "snapshot")
    const update = {
        revision: 1, files: [{ name: "orders.csv", content: Buffer.from("customer\n9\n").toString("base64") }],
        tables: [{ ...fileInput.tables[0], mode: "replace" }],
    }
    await revoke("POST", base + "/file-import", update, "import")
    assert.deepEqual(readdirSync(snapshotsDir), [id + ".sqlite"])
    const valid = await app.inject({ method: "POST", url: base + "/file-import", headers, payload: update })
    assert.equal(valid.statusCode, 200, valid.body)
    assert.equal(valid.json().fileRevision, 2)
})

function revokeAfterIntake(t: TestContext) {
    const check = SessionService.prototype.isAuthenticated
    return t.mock.method(SessionService.prototype, "isAuthenticated", function (this: SessionService, token: string | undefined) {
        const authorized = check.call(this, token)
        if (authorized) this.logout(token)
        return authorized
    })
}

test("a session revoked after initial authentication cannot replay a data source receipt", async (t) => {
    const { app, login, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const payload = { name: "source", engine: "sqlite", config: { path: createSqliteFile("source", []) } }
    const headers = { ...WRITE_HEADERS, cookie, "idempotency-key": randomUUID() }
    const request = () => app.inject({ method: "POST", url: "/api/datasources", headers, payload })
    const first = await request()
    assert.equal(first.statusCode, 201, first.body)
    assert.deepEqual((await request()).json(), first.json())
    const begin = t.mock.method(CreateOperations.prototype, "begin")
    revokeAfterIntake(t)
    const response = await request()
    assert.equal(response.statusCode, 401, response.body)
    assert.equal(begin.mock.callCount(), 0)
})

test("deletion rechecks the session after request intake and under the catalog write lock", async (t) => {
    const { app, login, storage, catalog, createSource, createSqliteFile } = await setup(t)
    const cookie = await login()
    const id = await createSource(cookie, "source", createSqliteFile("source", []))
    const remove = (cookie: string) => app.inject({
        method: "DELETE", url: "/api/datasources/" + id, headers: { ...WRITE_HEADERS, cookie },
    })
    const sessions = new SessionService(new AuthStore(storage.db))
    const intake = revokeAfterIntake(t)
    const write = DatasourceCatalog.prototype.write.bind(catalog)
    const transaction = t.mock.method(DatasourceCatalog.prototype, "write")
    assert.equal((await remove(cookie)).statusCode, 401)
    assert.equal(transaction.mock.callCount(), 0)
    intake.mock.restore()
    const second = await login()
    transaction.mock.mockImplementationOnce(<T>(work: () => T) => {
        sessions.logout(second.split("=")[1])
        return write(work)
    })
    assert.equal((await remove(second)).statusCode, 401)
    assert.equal(transaction.mock.callCount(), 1)
    assert.ok(catalog.getPublic(id))
    assert.equal((await remove(await login())).statusCode, 200)
    assert.equal(catalog.getPublic(id), null)
})
