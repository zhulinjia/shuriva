import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { Client } from "pg"
import type { NoteTarget } from "../../server/datasources/note-contracts.js"
import { PostgresNoteDriver } from "../../server/datasources/note-postgres.js"

function temporaryTarget(): NoteTarget {
    const resourceId = randomUUID()
    const config = {
        host: "127.0.0.1", port: 5432, database: "shuriva_note_" + resourceId.replaceAll("-", ""), schema: "public",
        ssl: false, user: "reader", password: "read-only",
    }
    return {
        source: { id: randomUUID(), name: "test", engine: "postgresql", config },
        writer: { user: "note_writer", password: "write-only" },
        verifier: { user: "note_verifier", password: "verify-only" },
        resourceId, table: "members", keyField: "id", versionField: "version", noteField: "note",
        scopeField: "scope", scopeValue: "enabled", filters: [],
    }
}

const snapshot = { before: null, version: 7, fingerprint: "abc" }
const receipt = { executionId: randomUUID(), digest: "def", version: 7 }

test("note pilot rejects non-fixture targets, absent credentials and ambiguous predicates before opening a socket", async (t) => {
    const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected connection") })
    const driver = new PostgresNoteDriver()
    const target = temporaryTarget()
    const { source } = target
    for (const override of [
        { host: "localhost" }, { host: "192.0.2.1" }, { database: "postgres" }, { database: source.config.database + "1" },
        { schema: "other" }, { port: 0 }, { ssl: true }, { password: "" }, { user: "postgres" },
    ]) {
        const wrong = { ...target, source: { ...source, config: { ...source.config, ...override } } }
        await assert.rejects(driver.inspect(wrong, 1))
        assert.equal(await driver.commit(wrong, 1, "x", snapshot, receipt, assert.fail), "failed")
    }
    const cases: Partial<NoteTarget>[] = [
        { writer: source.config }, { verifier: target.writer }, { writer: { ...target.writer, password: "" } },
        { resourceId: randomUUID() }, { table: "界".repeat(22) }, { noteField: "note\0" }, { scopeValue: "" },
        { filters: [{ field: "id", operator: "gt", value: 0 }] }, { filters: [{ field: "note", operator: "eq", value: null }] },
    ]
    for (const override of cases) {
        const wrong = { ...target, ...override }
        await assert.rejects(driver.inspect(wrong, 1))
        assert.equal(await driver.commit(wrong, 1, "x", snapshot, receipt, assert.fail), "failed")
    }
    await assert.rejects(driver.inspect(target, 1.5))
    await assert.rejects(driver.inspect(target, 2 ** 31))
    await driver.close()
    await assert.rejects(driver.inspect(target, 1))
    assert.equal(await driver.verify(target, receipt), false)
    assert.equal(connect.mock.callCount(), 0)
})

test("note connections are purpose-specific and always closed, including on connect failure", async (t) => {
    const users: string[] = []
    t.mock.method(Client.prototype, "connect", async function (this: Client) {
        users.push(this.user!)
        throw new Error("sensitive driver information")
    })
    const end = t.mock.method(Client.prototype, "end", async () => {})
    const driver = new PostgresNoteDriver()
    const target = temporaryTarget()
    await assert.rejects(driver.inspect(target, 1), { message: "无法核对备注或记录已变化，请刷新后重试。" })
    assert.equal(await driver.commit(target, 1, "x", snapshot, receipt, assert.fail), "failed")
    assert.equal(await driver.verify(target, receipt), false)
    await driver.close()
    assert.deepEqual(users, ["reader", "note_writer", "note_verifier"])
    assert.equal(end.mock.callCount(), 3)
})
