import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { parse } from "csv-parse/sync"
import { createApp } from "../../server/app.js"
import { createApplication } from "../../server/application.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { pageAction, workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"
import { WRITE_HEADERS } from "./fixture.js"

test("export uses the displayed page size and offset and binds both to the confirmation", async t => {
    const fixture = await workflowFixture(t)
    const { app, post, base } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const path = base + "csv/export/"
    const input = { revision: 1, params: { offset: 1, table: { pageSize: 1 } }, idempotencyKey: randomUUID() }
    const preview = await post(path + "prepare", input)
    assert.equal(preview.statusCode, 200, preview.body)
    assert.equal(preview.json().rowCount, 1)
    assert.deepEqual(preview.json().columns, ["id", "buyer"])
    const confirm = { ...input, confirmation: preview.json().confirmation }
    for (const params of [{ offset: 1 }, { offset: 1, table: { pageSize: 2 } }, { offset: 0, table: { pageSize: 1 } }]) {
        assert.equal((await post(path + "execute", { ...confirm, params })).statusCode, 409)
    }
    const ticket = await post(path + "execute", confirm)
    assert.equal(ticket.statusCode, 200, ticket.body)
    const download = await post("/api/action-downloads", { token: ticket.json().token })
    assert.equal(download.statusCode, 200)
    assert.deepEqual(parse(download.rawPayload, { bom: true }), [["id", "buyer"], ["2", "'=2+3"]])
    const larger = await post(path + "prepare", { ...input, idempotencyKey: randomUUID(), params: { table: { pageSize: 3 } } })
    assert.equal(larger.statusCode, 200, larger.body)
    assert.equal(larger.json().rowCount, 3)
})

test("saved export enforces grant, component, revision, current page, session and reauthorization on download", async (t) => {
    const fixture = await workflowFixture(t)
    const { app, login, post, base, session } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const path = base + "csv/export/"
    const request = () => ({ revision: 1, params: { offset: 0 }, idempotencyKey: randomUUID() })
    const input = request()
    const closed = await createApp(fixture.storage)
    try {
        const res = await closed.inject({ method: "POST", url: path + "prepare", headers: { ...WRITE_HEADERS, cookie: session }, payload: input })
        assert.equal(res.statusCode, 403)
    } finally { await closed.close() }
    const grant = fixture.grants[0]!
    grant.enabled = false
    assert.equal((await post(path + "prepare", input)).statusCode, 403)
    assert.equal(fixture.storage.db.prepare("SELECT * FROM export_audit").all().length, 0)
    grant.enabled = true
    assert.equal((await post(path + "prepare", input, "")).statusCode, 401)
    assert.equal((await post(path + "prepare", { ...input, columns: ["internal"] })).statusCode, 400)
    assert.equal((await post(path + "prepare", { ...input, revision: 2 })).statusCode, 409)
    assert.equal((await post(base + "csv/prepare", { key: 1, revision: 1, idempotencyKey: randomUUID(), note: "x" })).statusCode, 403)
    const other = await login()
    const issue = async () => {
        const intent = request()
        const preview = await post(path + "prepare", intent)
        assert.equal(preview.statusCode, 200, preview.body)
        assert.deepEqual(preview.json().columns, ["id", "buyer"])
        assert.equal(preview.json().rowCount, 2)
        assert.doesNotMatch(preview.body, /internal|不可导出|阿岚|=2/)
        const confirm = { ...intent, confirmation: preview.json().confirmation }
        assert.equal((await post(path + "execute", { ...confirm, params: { offset: 2 } })).statusCode, 409)
        const ticket = await post(path + "execute", confirm)
        assert.equal(ticket.statusCode, 200, ticket.body)
        return { token: ticket.json().token }
    }
    const download = "/api/action-downloads"
    const first = await issue()
    assert.equal((await post(download, first, other)).statusCode, 403)
    const res = await post(download, first)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers["cache-control"], "no-store")
    assert.deepEqual(parse(res.rawPayload, { bom: true }), [["id", "buyer"], ["1", "阿岚"], ["2", "'=2+3"]])
    assert.equal((await post(download, first)).statusCode, 403)
    const modified = await issue()
    fixture.db.exec("UPDATE payments SET buyer='更改' WHERE id=1")
    assert.equal((await post(download, modified)).statusCode, 403)
    const reenabled = await issue()
    const revoked = await issue()
    grant.enabled = false
    assert.equal((await post(download, revoked)).statusCode, 403)
    grant.enabled = true
    grant.revision++
    assert.equal((await post(download, reenabled)).statusCode, 403)
    assert.equal((await post(path + "prepare", request())).statusCode, 403)
    const audit = fixture.storage.db.prepare("SELECT * FROM export_audit WHERE event='released'").all()
    assert.equal(audit.length, 1)
    assert.doesNotMatch(JSON.stringify(audit), /不可导出|更改|阿岚|internal/)
})

test("an identical managed file replacement invalidates the ticket and the exported page respects its query predicates", async (t) => {
    const fixture = await workflowFixture(t)
    const { app, post } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const files = [{ name: "payments.csv", content: Buffer.from("id,buyer,internal\n1,Lee,X\n2,Other,Y").toString("base64") }]
    const selection = { fileIndex: 0, sheet: "payments", table: "payments" }
    const response = await post("/api/file-import", { name: "导出验收", files, tables: [{ ...selection, mode: "add" }] })
    assert.equal(response.statusCode, 201, response.body)
    const sourceId = response.json().id
    fixture.grants.push({ ...fixture.grants[0]!, sourceId })
    const services = createApplication(fixture.storage, undefined, fixture.workflows)
    fixture.resources.defer(() => services.close())
    const { tables, preferences } = await services.sources.describe(sourceId)
    const access = testAccess(tables)
    await services.sources.updateMetadata(sourceId, { ...preferences, access })
    const query = { ...fixture.candidate.queries[0]!, identity: undefined, datasourceId: sourceId }
    const byBuyer = (buyer: string) => ({ ...query, sql: "SELECT id, buyer, internal FROM payments WHERE buyer = :buyer ORDER BY id", parameters: { buyer } })
    const bind = (value: string) => services.catalog.bind(pageAction, byBuyer(value), tables, access)
    assert.throws(() => services.catalog.bind(pageAction, query, tables))
    assert.doesNotThrow(() => bind("Other"))
    for (const sql of [
        "SELECT id, internal AS buyer, buyer AS internal FROM payments",
        "SELECT id, UPPER(internal) AS buyer, internal FROM payments",
    ]) assert.throws(() => services.catalog.bind(pageAction, { ...query, sql }, tables, access))
    const saved = await services.workspaces.create(workspaceDocumentSchema.parse({
        ...fixture.candidate, title: "文件验收", actions: [bind("Lee")],
        queries: [byBuyer("Lee")],
    }))
    const path = "/api/workspaces/" + saved.id + "/actions/csv/export/"
    const input = { revision: 1, idempotencyKey: randomUUID() }
    const preview = await post(path + "prepare", input)
    assert.equal(preview.statusCode, 200, preview.body)
    assert.equal(preview.json().rowCount, 1)
    const ticket = await post(path + "execute", { ...input, confirmation: preview.json().confirmation })
    assert.equal(ticket.statusCode, 200, ticket.body)
    const replacement = await post("/api/datasources/" + sourceId + "/file-import", {
        revision: 1, files, tables: [{ ...selection, mode: "replace" }],
    })
    assert.equal(replacement.statusCode, 200, replacement.body)
    assert.equal((await post("/api/action-downloads", { token: ticket.json().token })).statusCode, 403)
})
