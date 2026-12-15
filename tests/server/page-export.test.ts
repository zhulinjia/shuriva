import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { parse } from "csv-parse/sync"
import { PageExport } from "../../server/actions/page-export.js"
import type { ActionLocation, PageReader } from "../../server/actions/workflow-policy.js"
import { ServiceError } from "../../server/errors.js"
import { createStorage } from "../../server/storage.js"
import type { ExportRequest } from "../../shared/schemas/workflow.js"

const location = { id: randomUUID(), actionId: "exportPage" }
function request(): ExportRequest {
    return { revision: 7, params: { offset: 12, controls: { search: "private filter" } }, idempotencyKey: randomUUID() }
}

function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-export-"))
    let storage = createStorage(dir)
    assert.equal(storage.db.prepare("SELECT name FROM sqlite_master WHERE name = 'export_audit'").get(), undefined)
    const page: Awaited<ReturnType<PageReader>> = {
        sourceId: randomUUID(), sourceName: "private source", table: "private table", stamp: "private policy",
        columns: ["amount", "name"], rows: [{ amount: -10, name: "private name", hidden: "secret value" }],
    }
    const access = { authorized: true, active: true, onRead() {} }
    const caller = {
        session: "private session",
        assertCurrent() { if (!access.active) throw new ServiceError("unauthorized", "Session expired") },
    }
    const reads: { location: ActionLocation; input: ExportRequest; session: string }[] = []
    const read: PageReader = async (location, input, caller) => {
        reads.push({ location, input, session: caller.session })
        if (!access.authorized) throw new ServiceError("forbidden", "No export permission")
        access.onRead()
        return page
    }
    let service = new PageExport(storage, read)
    t.after(() => {
        service.close()
        storage.close()
        rmSync(dir, { recursive: true, force: true })
    })
    function restart() {
        service.close()
        storage.close()
        storage = createStorage(dir)
        service = new PageExport(storage, read)
        return service
    }
    async function issue(input = request()) {
        const { confirmation } = await service.prepare(location, input, caller)
        return service.execute(location, { ...input, confirmation }, caller)
    }
    return { service, page, access, caller, reads, restart, issue, db: storage.db, files: () => readdirSync(dir).sort() }
}

test("only the current projection is released, once, with fresh reads and a durable, redacted audit", async (t) => {
    const { service, page, caller, reads, db, files } = fixture(t)
    const before = files()
    const input = request()
    const preview = await service.prepare(location, input, caller)
    assert.match(preview.confirmation, /^[0-9a-f]{64}$/)
    assert.deepEqual(preview.columns, page.columns)
    assert.equal(preview.rowCount, 1)
    assert.equal(preview.sourceId, page.sourceId)
    assert.equal(preview.sourceName, page.sourceName)
    assert.equal(preview.table, page.table)
    assert.ok(!JSON.stringify(preview).includes("private name"))
    assert.deepEqual(await service.prepare(location, input, caller), preview)
    const confirm = { ...input, confirmation: preview.confirmation }
    const [ticket] = await Promise.all([
        service.execute(location, confirm, caller),
        assert.rejects(service.execute(location, confirm, caller), { code: "conflict" }),
    ])
    assert.match(ticket.token, /^[0-9a-f]{64}$/)
    assert.notEqual(ticket.token, preview.confirmation)
    await assert.rejects(service.download(ticket.token, { ...caller, session: "different" }), { code: "forbidden" })
    await assert.rejects(service.download(preview.confirmation, caller), { code: "forbidden" })
    const [buffer] = await Promise.all([
        service.download(ticket.token, caller),
        assert.rejects(service.download(ticket.token, caller), { code: "forbidden" }),
    ])
    assert.equal(buffer.byteLength, preview.byteCount)
    assert.equal(buffer.toString(), '\uFEFF"amount","name"\r\n"-10","private name"\r\n')
    assert.deepEqual(reads, Array(4).fill({ location, input, session: caller.session }))
    assert.deepEqual(files(), before)
    await assert.rejects(service.execute(location, confirm, caller), { code: "conflict" })
    await assert.rejects(service.download(ticket.token, caller), { code: "forbidden" })
    assert.deepEqual(db.prepare("SELECT event FROM export_audit ORDER BY rowid").all(), [
        { event: "prepared" }, { event: "issued" }, { event: "released" },
    ])
    const log = JSON.stringify([db.prepare("SELECT * FROM export_audit").all(), db.prepare("SELECT * FROM export_intents").all()])
    for (const secret of ["private", "hidden", "secret value", input.idempotencyKey, preview.confirmation, ticket.token]) {
        assert.ok(!log.includes(secret))
    }
})

test("CSV quotes headers and cells, protects formula prefixes and preserves typed values and embedded delimiters", async (t) => {
    const { service, page, caller, issue } = fixture(t)
    const risky = ["=1", "+2", "-3", "@a", "\ttext", "\rtext", "\ntext", "  =1", "\u200b+2", "＝1", "＋2", "－3", "＠a"]
    page.columns = ["=header", '逗号,"引号"', "flag", "blank"]
    page.rows = risky.map((text) => ({ "=header": text, '逗号,"引号"': '甲",=1\r\n乙', flag: false, blank: null }))
    const bytes = await service.download((await issue()).token, caller)
    assert.deepEqual(parse(bytes, { bom: true }), [
        ["'=header", '逗号,"引号"', "flag", "blank"],
        ...risky.map((text) => ["'" + text, '甲",=1\r\n乙', "false", ""]),
    ])
})

test("a confirmation cannot move between workspaces, actions, revisions, pages, sessions or authorized snapshots", async (t) => {
    const { service, page, caller } = fixture(t)
    const input = request()
    const { confirmation } = await service.prepare(location, input, caller)
    const confirm = { ...input, confirmation }
    const conflict = { code: "conflict" }
    for (const changed of [{ id: randomUUID() }, { actionId: "other" }]) {
        await assert.rejects(service.execute({ ...location, ...changed }, confirm, caller), conflict)
    }
    for (const changed of [{ revision: 8 }, { params: { offset: 0 } }, { idempotencyKey: randomUUID() }, { confirmation: "0".repeat(64) }]) {
        await assert.rejects(service.execute(location, { ...confirm, ...changed }, caller), conflict)
    }
    await assert.rejects(service.execute(location, confirm, { ...caller, session: "other" }), conflict)
    await assert.rejects(service.prepare(location, { ...input, revision: 8 }, caller), conflict)
    const original = structuredClone(page)
    for (const changed of [
        { stamp: "new grant" }, { sourceId: randomUUID() }, { sourceName: "renamed" }, { table: "other" },
        { columns: ["name", "amount"] }, { rows: [{ name: "private name", amount: "-10" }] },
    ]) {
        const next = request()
        const preview = await service.prepare(location, next, caller)
        const ticket = await service.execute(location, { ...next, confirmation: preview.confirmation }, caller)
        const current = request()
        const prepared = await service.prepare(location, current, caller)
        Object.assign(page, changed)
        await assert.rejects(service.execute(location, { ...current, confirmation: prepared.confirmation }, caller), conflict)
        await assert.rejects(service.download(ticket.token, caller), { code: "forbidden" })
        Object.assign(page, original)
        await assert.rejects(service.download(ticket.token, caller), { code: "forbidden" })
    }
})

test("revocation and a session expiring during a read prevent both issuance and delivery", async (t) => {
    const { service, caller, access, issue, db, files } = fixture(t)
    const before = files()
    access.authorized = false
    await assert.rejects(service.prepare(location, request(), caller), { code: "forbidden" })
    assert.deepEqual(db.prepare("SELECT * FROM export_audit").all(), [])
    assert.deepEqual(files(), before)
    for (const revoke of [() => { access.authorized = false }, () => { access.onRead = () => { access.active = false } }]) {
        access.authorized = access.active = true
        access.onRead = () => {}
        const { token } = await issue()
        const input = request()
        const { confirmation } = await service.prepare(location, input, caller)
        revoke()
        const expected = { code: access.authorized ? "unauthorized" : "forbidden" }
        await assert.rejects(service.execute(location, { ...input, confirmation }, caller), expected)
        access.active = true
        await assert.rejects(service.download(token, caller), expected)
    }
    assert.deepEqual(db.prepare("SELECT * FROM export_audit WHERE event = 'released'").all(), [])
})

test("empty pages, absent allowed columns and limits are checked before reserving a key, including escaped UTF-8 bytes", async (t) => {
    const { service, page, caller, issue } = fixture(t)
    const input = request()
    page.columns = ["x"]
    page.rows = []
    await assert.rejects(service.prepare(location, input, caller), { reason: "export_empty" })
    page.rows = [{ hidden: "not a visible column" }]
    await assert.rejects(service.prepare(location, input, caller), { code: "conflict" })
    page.rows = Array(201).fill({ x: true })
    await assert.rejects(service.prepare(location, input, caller), { reason: "export_limit" })
    page.rows.pop()
    assert.equal((await service.prepare(location, request(), caller)).rowCount, 200)
    // 3 BOM bytes, 5 header bytes, 4 framing bytes, then one 3-byte character and a doubled quote.
    const exact = '甲"' + "x".repeat(1024 * 1024 - 17)
    page.rows = [{ x: exact + "x" }]
    await assert.rejects(service.prepare(location, input, caller), { reason: "export_limit" })
    page.rows = [{ x: exact }]
    assert.equal((await service.download((await issue(input)).token, caller)).length, 1024 * 1024)
})

test("expired and interrupted tickets are unavailable and intent keys stay consumed across restart and audit retirement", async (t) => {
    const { service, caller, restart, issue, access } = fixture(t)
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    const first = request()
    const preview = await service.prepare(location, first, caller)
    t.mock.timers.setTime(preview.expiresAt)
    await assert.rejects(service.execute(location, { ...first, confirmation: preview.confirmation }, caller), { code: "conflict" })
    const expired = await issue()
    t.mock.timers.setTime(expired.expiresAt)
    await assert.rejects(service.download(expired.token, caller), { code: "forbidden" })
    const slow = await issue()
    access.onRead = () => t.mock.timers.setTime(slow.expiresAt)
    await assert.rejects(service.download(slow.token, caller), { code: "forbidden" })
    access.onRead = () => {}
    const second = request()
    const ticket = await issue(second)
    const reopened = restart()
    await assert.rejects(reopened.download(ticket.token, caller), { code: "forbidden" })
    await assert.rejects(reopened.prepare(location, second, caller), { code: "conflict" })
    t.mock.timers.setTime(Date.now() + 100 * 86_400_000)
    await reopened.prepare(location, request(), caller)
    for (const input of [first, second]) await assert.rejects(reopened.prepare(location, input, caller), { code: "conflict" })
})

test("a missing audit prevents a confirmation, ticket or release; closing during a read prevents delivery", async (t) => {
    const { service, caller, access, issue, db } = fixture(t)
    const input = request()
    const { confirmation } = await service.prepare(location, input, caller)
    const { token } = await issue()
    const another = await issue()
    db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON export_audit BEGIN SELECT RAISE(IGNORE); END")
    const expected = { reason: "action_storage_unavailable" }
    await assert.rejects(service.prepare(location, request(), caller), expected)
    await assert.rejects(service.execute(location, { ...input, confirmation }, caller), expected)
    await assert.rejects(service.download(token, caller), expected)
    db.exec("DROP TRIGGER unavailable")
    await assert.rejects(service.download(token, caller), { code: "forbidden" })
    access.onRead = () => service.close()
    await assert.rejects(service.download(another.token, caller), { code: "forbidden" })
})

test("pending confirmations and tickets share one bounded capacity and expiry frees it", async (t) => {
    const { service, caller, issue } = fixture(t)
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    const ticket = await issue()
    for (let i = 1; i < 64; i++) await service.prepare(location, request(), caller)
    const next = request()
    await assert.rejects(service.prepare(location, next, caller), { code: "rate_limited" })
    t.mock.timers.setTime(ticket.expiresAt)
    await service.prepare(location, next, caller)
})
