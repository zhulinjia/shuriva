import { createHash } from "node:crypto"
import { Client } from "pg"
import { notePrepareSchema } from "../../shared/schemas/note-action.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../shared/schemas/workspace.js"
import { quoteIdentifier } from "./dialects/sql.js"
import type { NoteDriver, NoteReceipt, NoteSnapshot, NoteTarget } from "./note-contracts.js"

type Purpose = "reader" | "writer" | "verifier"
const roles = { reader: "reader", writer: "note_writer", verifier: "note_verifier" }

function ensure(ok: unknown): asserts ok {
    if (!ok) throw new Error("备注试点不可用。")
}

function identifier(name: string) {
    // PostgreSQL truncates longer identifiers. Never let two configured targets alias.
    ensure(name && Buffer.byteLength(name) <= 63 && !/[\0\p{Surrogate}]/u.test(name))
    return quoteIdentifier(name, "postgresql")
}

function connection(target: NoteTarget, purpose: Purpose) {
    const { source, resourceId, writer, verifier } = target
    const { host, port, schema, database, ssl } = source.config
    ensure(source.engine === "postgresql" && host === "127.0.0.1" && Number.isInteger(port) && port > 0 && port <= 65535)
    ensure(schema === "public" && ssl === false && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(resourceId))
    ensure(database === "shuriva_note_" + resourceId.replaceAll("-", ""))
    const credentials = { reader: source.config, writer, verifier }
    // Reconciliation remains possible after revoking the writer and reader.
    const required: Purpose[] = purpose === "verifier" ? [purpose] : ["reader", "writer", "verifier"]
    for (const role of required) {
        const credential = credentials[role]
        ensure(credential?.user === roles[role] && typeof credential.password === "string" && credential.password.length > 0)
    }
    const { user, password } = credentials[purpose]
    return new Client({
        host, port, database, ssl, user, password,
        application_name: "shuriva-note-" + purpose,
        options: "-c search_path=pg_catalog",
        connectionTimeoutMillis: 5000,
        statement_timeout: 5000,
        lock_timeout: 1500,
        idle_in_transaction_session_timeout: 5000,
        query_timeout: 6500,
    })
}

// The fixture owner alone provisions this marker and pins the permanent, unique receipt relation.
// A different source alias is acceptable only if it resolves to the same physical resource.
async function checkResource(client: Client, target: NoteTarget, purpose: Purpose) {
    const result = await client.query(
        `SELECT marker.resource_id
         FROM ONLY shuriva.note_resource marker
         JOIN pg_class c ON c.oid = marker.receipts AND c.oid = 'shuriva.note_receipts'::regclass
         JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary AND i.indisvalid AND i.indnkeyatts = 1
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
             AND a.attname = 'execution_id' AND a.atttypid = 'text'::regtype
         JOIN pg_roles r ON r.rolname = current_user
         WHERE marker.singleton AND marker.resource_id = $1 AND current_user = $2
           AND current_database() = $3 AND inet_server_addr() = '127.0.0.1' AND inet_server_port() = $4
           AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls OR r.rolreplication)
           AND NOT has_table_privilege(marker.tableoid, 'DELETE,TRUNCATE,TRIGGER')
           AND NOT has_any_column_privilege(marker.tableoid, 'INSERT,UPDATE')
           AND c.relkind = 'r' AND c.relpersistence = 'p'
           AND NOT (c.relhassubclass OR c.relispartition OR c.relhasrules OR c.relhastriggers OR c.relrowsecurity)
           AND NOT has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER')
           AND NOT has_any_column_privilege(c.oid, 'UPDATE')
           AND has_any_column_privilege(c.oid, 'INSERT') = $5 AND has_any_column_privilege(c.oid, 'SELECT') = $6
         LIMIT 2`,
        [target.resourceId, roles[purpose], target.source.config.database, target.source.config.port,
            purpose === "writer", purpose === "verifier"],
    )
    ensure(result.rowCount === 1)
}

type Column = {
    name: string
    kind: string
    required: boolean
    primary: boolean
    readable: boolean
    writable: boolean
}

async function checkTable(client: Client, target: NoteTarget, plan: ReturnType<typeof rowPlan>) {
    const { rows } = await client.query<Column>(
        `SELECT c.oid, i.indexrelid, a.attnum, a.attname AS name, a.atttypid::regtype::text AS kind,
                a.atttypmod, a.attcollation, a.attnotnull AS required, a.attgenerated,
                a.attnum = i.indkey[0] AS primary,
                (SELECT string_agg(p.oid::text || ':' || p.xmin::text, ',' ORDER BY p.oid)
                 FROM pg_policy p WHERE p.polrelid = c.oid) AS policy_versions,
                has_column_privilege('reader', c.oid, a.attnum, 'SELECT')
                    AND has_column_privilege('note_writer', c.oid, a.attnum, 'SELECT') AS readable,
                has_column_privilege('note_writer', c.oid, a.attnum, 'UPDATE') AS writable
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary AND i.indisvalid AND i.indnkeyatts = 1 AND i.indimmediate
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind = 'r' AND c.relpersistence = 'p'
           AND c.relrowsecurity AND NOT (c.relispartition OR c.relhassubclass OR c.relhasrules OR c.relhastriggers)
           AND NOT has_table_privilege('reader', c.oid, 'DELETE,TRUNCATE,TRIGGER')
           AND NOT has_any_column_privilege('reader', c.oid, 'UPDATE,INSERT')
           AND NOT has_table_privilege('note_writer', c.oid, 'DELETE,TRUNCATE,TRIGGER')
           AND NOT has_any_column_privilege('note_writer', c.oid, 'INSERT')
           AND NOT has_table_privilege('note_verifier', c.oid, 'DELETE,TRUNCATE,TRIGGER')
           AND NOT has_any_column_privilege('note_verifier', c.oid, 'SELECT,UPDATE,INSERT')
         ORDER BY a.attnum`,
        [target.table],
    )
    const { keyField, noteField, versionField, scopeField } = target
    const fields = new Map(rows.map((row) => [row.name, row]))
    const key = fields.get(keyField)
    const version = fields.get(versionField)
    ensure(new Set([keyField, noteField, versionField, scopeField]).size === 4)
    ensure(key?.kind === "integer" && key.primary && key.required && key.readable)
    ensure(version?.kind === "integer" && version.required && version.readable)
    ensure(fields.get(noteField)?.kind === "text" && fields.get(noteField)?.readable)
    ensure(fields.get(scopeField)?.kind === "text" && fields.get(scopeField)?.readable)
    ensure(rows.every((row) => row.writable === (row.name === noteField || row.name === versionField)))
    for (const { field } of target.filters) {
        const column = fields.get(field)
        ensure(column?.readable && ["text", "integer", "boolean"].includes(column.kind))
    }
    return createHash("sha256")
        .update(JSON.stringify([target.resourceId, target.source.id, plan, rows]))
        .digest("hex")
}

function rowPlan(target: NoteTarget, key: number) {
    const { keyField, noteField, versionField, scopeField, scopeValue, filters } = target
    ensure(notePrepareSchema.shape.key.safeParse(key).success && scopeValue.trim() && !/[\0\p{Surrogate}]/u.test(scopeValue))
    ensure(filters.length <= WORKSPACE_QUERY_FILTER_LIMIT)
    const conditions = [`${identifier(keyField)} = $1`, `${identifier(scopeField)} COLLATE "C" = $2`]
    const values: (number | string | boolean)[] = [key, scopeValue]
    for (const { field, operator, value } of filters) {
        ensure(operator === "eq" && value !== null && value !== "")
        ensure(typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))
        conditions.push(`${identifier(field)} = $${values.push(value)}`)
    }
    const table = "public." + identifier(target.table)
    return { table, note: identifier(noteField), version: identifier(versionField), where: conditions.join(" AND "), values }
}

async function readRow(client: Client, target: NoteTarget, plan: ReturnType<typeof rowPlan>, lock: boolean): Promise<NoteSnapshot> {
    const { table, note, version, where, values } = plan
    // A zero-row SELECT holds ACCESS SHARE to the end of the transaction with just column grants.
    await client.query(`SELECT ${identifier(target.keyField)} FROM ONLY ${table} LIMIT 0`)
    const fingerprint = await checkTable(client, target, plan)
    const { rows } = await client.query<{ before: string | null; version: number }>(
        `SELECT ${note} AS before, ${version} AS version FROM ONLY ${table}
         WHERE ${where} AND (${note} IS NULL OR length(${note}) <= 4000) LIMIT 2 ${lock ? "FOR UPDATE" : ""}`,
        values,
    )
    const row = rows[0]
    ensure(rows.length === 1 && row)
    ensure(row.before === null || row.before.length <= 4000)
    return { ...row, fingerprint }
}

async function writeRow(
    client: Client,
    target: NoteTarget,
    plan: ReturnType<typeof rowPlan>,
    input: string,
    snapshot: NoteSnapshot,
    receipt: NoteReceipt,
    assertCurrent: () => void,
) {
    const current = await readRow(client, target, plan, true)
    ensure(current.fingerprint === snapshot.fingerprint && current.version === snapshot.version && current.before === snapshot.before)
    ensure(input !== current.before && current.version < 2147483647)
    ensure(receipt.version === snapshot.version && receipt.digest && receipt.executionId)
    const { table, note, version, where, values } = plan
    const n = values.length
    assertCurrent()
    const update = await client.query<{ note: string; version: number }>(
        `UPDATE ONLY ${table} SET ${note} = $${n + 1}, ${version} = ${version} + 1
         WHERE ${where} AND ${version} = $${n + 2} AND ${note} COLLATE "C" IS NOT DISTINCT FROM $${n + 3}
         RETURNING ${note} AS note, ${version} AS version`,
        [...values, input, snapshot.version, snapshot.before],
    )
    ensure(update.rowCount === 1 && update.rows[0]?.note === input && update.rows[0].version === snapshot.version + 1)
    const inserted = await client.query(
        "INSERT INTO shuriva.note_receipts (execution_id, digest, version, result) VALUES ($1, $2, $3, 'succeeded')",
        [receipt.executionId, receipt.digest, receipt.version],
    )
    ensure(inserted.rowCount === 1)
    // Both writes now hold ROW EXCLUSIVE. Reject any schema or permission drift during the earlier checks.
    await checkResource(client, target, "writer")
    ensure(await checkTable(client, target, plan) === snapshot.fingerprint)
}

async function session<T>(target: NoteTarget, purpose: Purpose, run: (client: Client) => Promise<T>) {
    const client = connection(target, purpose)
    // pg emits an additional error event if the server disappears between queries.
    client.on("error", () => {})
    try {
        await client.connect()
        await client.query(purpose === "writer" ? "BEGIN" : "BEGIN READ ONLY")
        if (purpose === "writer") await client.query("LOCK TABLE ONLY shuriva.note_receipts IN ROW EXCLUSIVE MODE")
        if (purpose === "verifier") await client.query("LOCK TABLE ONLY shuriva.note_receipts IN ACCESS SHARE MODE")
        await checkResource(client, target, purpose)
        return await run(client)
    } finally {
        // No reuse. Closing also aborts any open read or uncommitted write transaction.
        await client.end().catch(() => {})
    }
}

/** Only accepts the local disposable PostgreSQL pilot. No schema provisioning or credential fallback. */
export class PostgresNoteDriver implements NoteDriver {
    private closed = false
    private readonly pending = new Set<Promise<unknown>>()

    private async run<T>(target: NoteTarget, purpose: Purpose, operation: (client: Client) => Promise<T>) {
        ensure(!this.closed)
        const work = session(target, purpose, operation)
        this.pending.add(work)
        try {
            return await work
        } finally {
            this.pending.delete(work)
        }
    }

    async inspect(target: NoteTarget, key: number) {
        try {
            const plan = rowPlan(target, key)
            return await this.run(target, "reader", (client) => readRow(client, target, plan, false))
        } catch {
            throw new Error("无法核对备注或记录已变化，请刷新后重试。")
        }
    }

    async commit(
        target: NoteTarget,
        key: number,
        note: string,
        snapshot: NoteSnapshot,
        receipt: NoteReceipt,
        assertCurrent: () => void,
    ): ReturnType<NoteDriver["commit"]> {
        let committing = false
        try {
            ensure(notePrepareSchema.shape.note.safeParse(note).success)
            const plan = rowPlan(target, key)
            return await this.run(target, "writer", async (client) => {
                try {
                    await writeRow(client, target, plan, note, snapshot, receipt, assertCurrent)
                    assertCurrent()
                } catch {
                    const rollback = await client.query("ROLLBACK").catch(() => null)
                    return rollback?.command === "ROLLBACK" ? "failed" : "unknown"
                }
                // Once COMMIT was sent, even a lost acknowledgement must block redispatch.
                committing = true
                const { command } = await client.query("COMMIT")
                return command === "COMMIT" ? "succeeded" : "unknown"
            })
        } catch {
            return committing ? "unknown" : "failed"
        }
    }

    async verify(target: NoteTarget, receipt: NoteReceipt) {
        try {
            return await this.run(target, "verifier", async (client) => {
                const result = await client.query(
                    `SELECT 1 FROM ONLY shuriva.note_receipts
                     WHERE execution_id = $1 AND digest = $2 AND version = $3 AND result = 'succeeded' LIMIT 2`,
                    [receipt.executionId, receipt.digest, receipt.version],
                )
                return result.rowCount === 1
            })
        } catch {
            return false
        }
    }

    async close() {
        this.closed = true
        await Promise.allSettled(this.pending)
    }
}
