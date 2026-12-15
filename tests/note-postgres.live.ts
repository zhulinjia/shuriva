import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { test } from "node:test"
import { Client, type QueryResult } from "pg"
import type { NoteTarget } from "../server/datasources/note-contracts.js"
import { PostgresNoteDriver } from "../server/datasources/note-postgres.js"
import { startNotePostgres } from "./fixtures/note-postgres.js"

const receipt = (version: number) => ({ executionId: randomUUID(), digest: randomBytes(32).toString("hex"), version })
const authorized = () => {}

test("PostgreSQL note pilot on a fresh, loopback-only cluster", async (t) => {
    const bin = process.env.SHURIVA_PG_BIN
    assert.ok(bin, "Set SHURIVA_PG_BIN to the PostgreSQL bin directory")
    const db = await startNotePostgres(bin)
    const driver = new PostgresNoteDriver()
    t.after(async () => {
        await driver.close()
        await db.close()
    })
    const { admin, source, writer, verifier, resourceId } = db
    const target: NoteTarget = {
        source: { ...source, id: randomUUID() }, writer, verifier, resourceId, table: "members", keyField: "id",
        noteField: "note", versionField: "version", scopeField: "scope", scopeValue: "enabled",
        filters: [{ field: "nickname", operator: "eq", value: "小林" }],
    }

    await t.test("database grants and RLS enforce separate reader, writer and receipt roles", async () => {
        for (const role of [source.config, writer, verifier]) {
            const client = new Client({ ...source.config, user: role.user, password: role.password })
            await client.connect()
            try {
                const denied = { code: "42501" }
                await assert.rejects(client.query("DELETE FROM public.members"), denied)
                await assert.rejects(client.query("UPDATE public.members SET nickname = 'other'"), denied)
                await assert.rejects(client.query("DELETE FROM shuriva.note_receipts"), denied)
                await assert.rejects(client.query("UPDATE shuriva.note_resource SET resource_id = 'other'"), denied)
                if (role !== verifier) await assert.rejects(client.query("SELECT * FROM shuriva.note_receipts"), denied)
                if (role === verifier) await assert.rejects(client.query("SELECT note FROM public.members"), denied)
                if (role === writer) {
                    const result = await client.query("UPDATE public.members SET note = 'blocked' WHERE id = 2")
                    assert.equal(result.rowCount, 0)
                } else {
                    await assert.rejects(client.query("UPDATE public.members SET note = 'blocked' WHERE id = 1"), denied)
                    await assert.rejects(client.query("INSERT INTO shuriva.note_receipts VALUES ('a','b',7,'succeeded')"), denied)
                }
            } finally {
                await client.end()
            }
        }
    })

    await t.test("a reader policy change before the writer locks the row invalidates the preview", async () => {
        const prior = await driver.inspect(target, 1)
        await admin.query("ALTER POLICY read_members ON public.members USING (false)")
        try {
            assert.equal(await driver.commit(target, 1, "不可见", prior, receipt(7), authorized), "failed")
            assert.equal((await db.row()).version, 7)
            assert.equal(await db.receiptCount(), 0)
        } finally {
            await admin.query("ALTER POLICY read_members ON public.members USING (true)")
        }
    })

    const initial = await db.row()
    const prepared = await driver.inspect(target, 1)
    assert.equal(prepared.before, "原备注")
    assert.equal(prepared.version, 7)
    await t.test("fixed predicates, scope, ordinary table, entire primary key and fingerprint are mandatory", async () => {
        await assert.rejects(driver.inspect({ ...target, filters: [] }, 2))
        await assert.rejects(driver.inspect({ ...target, noteField: "nickname" }, 1))
        await assert.rejects(driver.inspect({ ...target, table: 'members" --' }, 1))
        await assert.rejects(driver.inspect({ ...target, filters: [{ field: "nickname", operator: "eq", value: "' OR true --" }] }, 1))
        await admin.query("CREATE VIEW public.projection AS SELECT * FROM public.members; GRANT SELECT ON public.projection TO reader")
        await assert.rejects(driver.inspect({ ...target, table: "projection" }, 1))
        await admin.query("ALTER TABLE public.members DROP CONSTRAINT members_pkey, ADD PRIMARY KEY (id, scope)")
        await assert.rejects(driver.inspect(target, 1))
        await admin.query("ALTER TABLE public.members DROP CONSTRAINT members_pkey, ADD PRIMARY KEY (id)")
        const snapshot = await driver.inspect(target, 1)
        assert.notEqual(snapshot.fingerprint, prepared.fingerprint)
        await admin.query("ALTER TABLE public.members ADD COLUMN extra text")
        assert.equal(await driver.commit(target, 1, "x", snapshot, receipt(7), authorized), "failed")
        await admin.query("ALTER TABLE public.members DROP COLUMN extra")
        await admin.query("UPDATE shuriva.note_resource SET resource_id = 'different'")
        await assert.rejects(driver.inspect(target, 1))
        await admin.query("UPDATE shuriva.note_resource SET resource_id = $1", [resourceId])
    })

    await t.test("changed row, withdrawn read privilege or failed final authorization cannot commit", async () => {
        const snapshot = await driver.inspect(target, 1)
        const write = (check = authorized) => driver.commit(target, 1, "x", snapshot, receipt(7), check)
        for (const field of ["nickname", "scope", "note"] as const) {
            await admin.query(`UPDATE public.members SET ${field} = 'changed' WHERE id = 1`)
            assert.equal(await write(), "failed")
            await admin.query(`UPDATE public.members SET ${field} = $1 WHERE id = 1`, [initial[field]])
        }
        await admin.query("REVOKE SELECT ON public.members FROM reader")
        assert.equal(await write(), "failed")
        await admin.query("GRANT SELECT ON public.members TO reader")
        let checks = 0
        assert.equal(await write(() => {
            if (++checks === 2) throw new Error("session revoked")
        }), "failed")
        assert.equal(checks, 2)
        assert.deepEqual(await db.row(), initial)
        assert.equal(await db.receiptCount(), 0)
    })

    await t.test("a blocked row times out without retrying or changing either table", async () => {
        const snapshot = await driver.inspect(target, 1)
        await admin.query("BEGIN")
        try {
            await admin.query("SELECT id FROM public.members WHERE id = 1 FOR UPDATE")
            assert.equal(await driver.commit(target, 1, "blocked", snapshot, receipt(7), authorized), "failed")
        } finally {
            await admin.query("ROLLBACK")
        }
        assert.deepEqual(await db.row(), initial)
        assert.equal(await db.receiptCount(), 0)
    })

    const first = receipt(7)
    const second = receipt(7)
    const note = "会员 O'Hara $1 💬"
    const fresh = await driver.inspect(target, 1)
    const results = await Promise.all([first, second].map((r) => driver.commit(target, 1, note, fresh, r, authorized)))
    assert.deepEqual(results.toSorted(), ["failed", "succeeded"])
    const winner = results[0] === "succeeded" ? first : second
    assert.deepEqual(await db.row(), { ...initial, note, version: 8 })
    assert.equal((await db.row(2)).note, "受限备注")
    assert.equal(await db.receiptCount(), 1)
    assert.equal(await driver.verify(target, winner), true)
    assert.equal(await driver.verify(target, { ...winner, digest: "different" }), false)
    assert.equal(await driver.verify(target, { ...winner, version: 8 }), false)
    assert.equal(await driver.verify(target, { ...winner, executionId: randomUUID() }), false)

    const snapshot = await driver.inspect(target, 1)
    await t.test("a duplicate receipt rolls back both version and text", async () => {
        assert.equal(await driver.commit(target, 1, "other", snapshot, { ...winner, version: 8 }, authorized), "failed")
        assert.deepEqual(await db.row(), { ...initial, note, version: 8 })
        assert.equal(await db.receiptCount(), 1)
    })

    await t.test("lost COMMIT acknowledgement stays unknown and is only verified by the independent receipt reader", async (sub) => {
        const query: (this: Client, sql: string, values?: unknown[]) => Promise<QueryResult> = Client.prototype.query
        sub.mock.method(Client.prototype, "query", async function (this: Client, sql: string, values?: unknown[]) {
            const result = await query.call(this, sql, values)
            if (sql === "COMMIT") throw new Error("lost acknowledgement")
            return result
        })
        const final = receipt(8)
        assert.equal(await driver.commit(target, 1, "核对", snapshot, final, authorized), "unknown")
        assert.equal(await db.receiptCount(), 2)
        assert.deepEqual(await db.row(), { ...initial, note: "核对", version: 9 })
        await admin.query("ALTER ROLE note_writer NOLOGIN; ALTER ROLE reader NOLOGIN")
        assert.equal(await driver.verify({ ...target, writer: { user: "", password: "" } }, final), true)
        await admin.query("ALTER TABLE shuriva.note_receipts DROP CONSTRAINT note_receipts_pkey")
        assert.equal(await driver.verify(target, final), false)
    })
    await driver.close()
    const { rows } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name LIKE 'shuriva-note-%'")
    assert.equal(rows.length, 0)
})
