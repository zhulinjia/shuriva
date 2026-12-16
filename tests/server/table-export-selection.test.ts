import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test from "node:test"
import { parse } from "csv-parse/sync"
import { exportPageBytes } from "../../shared/table-export-snapshot.js"
import { exportRequestSchema, refundRequestSchema } from "../../shared/schemas/workflow.js"
import { workflowFixture, workflowHttp } from "../fixtures/workflow-pilot.js"

test("an oversized page offers only authorized columns and issues a grant only for a checked projection that fits", async (t) => {
    const fixture = await workflowFixture(t, undefined, { oversizedExport: true })
    const { app, post, base } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const path = base + "csv/export/"
    const request = { revision: 1, params: { offset: 0 }, idempotencyKey: randomUUID() }
    const prepare = (changes = {}) => post(path + "prepare", { ...request, ...changes })
    const offer = { offerColumns: true }
    assert.equal((await prepare()).statusCode, 400)
    assert.equal((await prepare({ ...offer, columns: ["id"] })).statusCode, 400)
    assert.equal((await prepare({ ...offer, params: { table: { pageSize: 1, search: { fields: ["id"], value: "1" } } } })).statusCode, 400)
    assert.equal((await prepare({ ...offer, selection: { indices: [0], snapshot: "0".repeat(64) } })).statusCode, 409)
    const result = await prepare(offer)
    assert.equal(result.statusCode, 200)
    assert.deepEqual(result.json(), {
        sourceId: fixture.sourceId, sourceName: "结算验收库", table: "payments", rowCount: 6, columns: ["id", "buyer"], reason: "export_limit",
    })
    const execute = (input: object) => post(path + "execute", { ...request, ...input })
    assert.equal((await execute({ confirmation: "0".repeat(64) })).statusCode, 409)
    assert.equal((await execute({ ...offer, confirmation: "0".repeat(64) })).statusCode, 400)
    assert.equal((await prepare({ columns: ["internal"] })).statusCode, 400)
    assert.equal((await prepare({ columns: ["buyer"] })).json().code, "export_limit")
    assert.deepEqual(fixture.storage.db.prepare("SELECT * FROM export_intents").all(), [])
    const columns = ["id"]
    const preview = await prepare({ columns })
    assert.equal(preview.statusCode, 200, preview.body)
    const { confirmation, byteCount } = preview.json()
    const ticket = await execute({ columns, confirmation })
    assert.equal(ticket.statusCode, 200)
    const downloaded = await post("/api/action-downloads", { token: ticket.json().token })
    assert.equal(downloaded.statusCode, 200)
    assert.equal(downloaded.rawPayload.length, byteCount)
    assert.deepEqual(parse(downloaded.rawPayload, { bom: true }), [["id"], ["1"], ["2"], ["3"], ["4"], ["5"], ["6"]])
    assert.deepEqual(fixture.storage.db.prepare("SELECT event FROM export_audit ORDER BY rowid").all(),
        [{ event: "prepared" }, { event: "issued" }, { event: "released" }])
    fixture.grants[0]!.enabled = false
    assert.equal((await prepare({ ...offer, idempotencyKey: randomUUID() })).statusCode, 403)
})

test("page exports allow only authorized columns and selected positions bound to an unchanged query page", async (t) => {
    const fixture = await workflowFixture(t)
    const { app, post, base } = await workflowHttp(fixture)
    fixture.resources.defer(() => app.close())
    const path = base + "csv/export/"
    const request = { revision: 1, params: { offset: 0 } }
    const page = await post(`/api/workspaces/${fixture.saved.id}/query`, { ...request, componentId: "list" })
    assert.equal(page.statusCode, 200, page.body)
    const fields = fixture.candidate.queries[0]!.fields
    const rows = page.json().rows
    assert.equal(rows.length, 2)
    const data = exportPageBytes(fields, rows)
    const snapshot = Buffer.from(await crypto.subtle.digest("SHA-256", data)).toString("hex")
    assert.equal(snapshot, createHash("sha256").update(data).digest("hex"))
    const selection = { indices: [1], snapshot }
    const input = { ...request, selection, columns: ["buyer"], idempotencyKey: randomUUID() }
    const prepare = (changes = {}) => post(path + "prepare", { ...input, idempotencyKey: randomUUID(), ...changes })
    const download = (token: string) => post("/api/action-downloads", { token })
    const issue = async (changes = {}) => {
        const intent = { ...input, idempotencyKey: randomUUID(), ...changes }
        const review = await post(path + "prepare", intent)
        assert.equal(review.statusCode, 200, review.body)
        assert.doesNotMatch(review.body, /阿岚|internal|不可导出|=2\+3/)
        assert.ok(!review.body.includes(snapshot))
        const confirmation = review.json().confirmation
        return { confirmation, confirm: (edit = {}) => post(path + "execute", { ...intent, confirmation, ...edit }) }
    }
    for (const columns of [["buyer", "internal"], ["internal"], [], ["buyer", "buyer"]]) {
        assert.equal((await prepare({ columns })).statusCode, 400)
    }
    for (const indices of [[], [-1], [0, 0], [1, 0], [200]]) {
        assert.equal((await prepare({ selection: { snapshot, indices } })).statusCode, 400)
    }
    assert.equal((await prepare({ selection: { snapshot, indices: [2] } })).statusCode, 409)
    assert.equal((await prepare({ selection: { snapshot: "f".repeat(64), indices: [1] } })).statusCode, 409)
    assert.equal((await prepare({ params: { offset: 2 } })).statusCode, 409)
    assert.equal((await prepare({ params: { orderBy: { field: "id", direction: "desc" } } })).statusCode, 409)
    assert.equal((await prepare({ params: { table: { pageSize: 1 } } })).statusCode, 409)
    assert.equal((await prepare({ params: { table: { pageSize: 2 } } })).statusCode, 200)
    const preview = await prepare()
    assert.equal(preview.statusCode, 200, preview.body)
    assert.equal(preview.json().rowCount, 1)
    assert.deepEqual(preview.json().columns, ["buyer"])
    const ticket = await issue()
    assert.equal((await ticket.confirm({ columns: ["id", "buyer"] })).statusCode, 409)
    assert.equal((await ticket.confirm({ selection: { snapshot, indices: [0] } })).statusCode, 409)
    const released = await ticket.confirm()
    assert.equal(released.statusCode, 200, released.body)
    const content = await download(released.json().token)
    assert.equal(content.statusCode, 200)
    assert.deepEqual(parse(content.rawPayload, { bom: true }), [["buyer"], ["'=2+3"]])
    assert.equal((await download(released.json().token)).statusCode, 403)
    const allRows = await issue({ selection: undefined, columns: ["id"] })
    assert.deepEqual(parse((await download((await allRows.confirm()).json().token)).rawPayload, { bom: true }), [["id"], ["1"], ["2"]])
    const pending = await issue()
    const stale = await (await issue()).confirm()
    fixture.db.exec("UPDATE payments SET internal='changed' WHERE id=1")
    assert.equal((await prepare()).statusCode, 409)
    assert.equal((await pending.confirm()).statusCode, 409)
    assert.equal((await download(stale.json().token)).statusCode, 409)
    const narrower = await issue({ selection: undefined, columns: ["id"] })
    fixture.db.exec("UPDATE payments SET buyer='updated' WHERE id=1")
    assert.equal((await narrower.confirm()).statusCode, 409)
    const audit = fixture.storage.db.prepare("SELECT * FROM export_audit WHERE event='released' ORDER BY rowid")
        .all() as { row_count: number }[]
    assert.deepEqual(audit.map(({ row_count }) => row_count), [1, 2])
    assert.doesNotMatch(JSON.stringify(audit), /阿岚|不可导出|buyer|internal|=2\+3/)
    assert.ok(!JSON.stringify(audit).includes(snapshot))
})

test("export scope options cannot be used for refunds or other page operations", () => {
    const request = { revision: 1, idempotencyKey: randomUUID() }
    for (const option of [{ columns: ["id"] }, { selection: { indices: [0], snapshot: "a".repeat(64) } }]) {
        assert.equal(exportRequestSchema.safeParse({ ...request, ...option }).success, true)
        assert.equal(refundRequestSchema.safeParse({ ...request, ...option, key: 1 }).success, false)
    }
    for (const params of [
        { rowKey: 1 }, { parent: { key: 1 } }, { link: { componentId: "chart", value: "A" } }, { chart: { unit: "month" } },
        { search: { field: "buyer", value: "A" } }, { table: { pageSize: 4, sorts: [{ field: "id", direction: "asc" }] } },
        { table: { pageSize: 4, where: { join: "and", groups: [{ join: "and", rules: [{ field: "id", operator: "isNull" }] }] } } },
        { table: { pageSize: 4, search: { fields: ["buyer"], value: "A" } } },
    ]) {
        assert.equal(exportRequestSchema.safeParse({ ...request, params }).success, false)
        assert.equal(refundRequestSchema.safeParse({ ...request, params, key: 1 }).success, false)
    }
})
