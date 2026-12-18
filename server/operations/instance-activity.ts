import type Database from "better-sqlite3"
import { releaseVersion } from "./readiness.js"
import { storageVersion } from "../storage-format.js"
import { eventSchema, type EventKind } from "../../shared/schemas/instance-activity.js"

const days = 30
const limit = 40
const cutoff = () => new Date(Date.now() - days * 86_400_000).toISOString()

/** Completed HTTP responses only. The operation ledgers own actual execution outcomes. */
export class InstanceActivity {
    #incomplete = false
    readonly #append
    constructor(private readonly db: Database.Database) {
        const insert = db.prepare("INSERT INTO audit(action,target,created_at) VALUES (?,?,?)")
        const prune = db.prepare("DELETE FROM audit WHERE id <= ? OR created_at < ?")
        this.#append = db.transaction((kind: EventKind, status: number) => {
            const row = insert.run(kind, String(status), new Date().toISOString())
            if (!row.changes) throw new Error("Missing activity")
            if (Number(row.lastInsertRowid) % 100 === 0) prune.run(Number(row.lastInsertRowid) - 10000, cutoff())
        })
    }

    record(kind: EventKind, status: number) {
        try {
            this.#append.immediate(kind, status)
            return true
        } catch {
            this.#incomplete = true
            return false
        }
    }

    read(before = Number.MAX_SAFE_INTEGER) {
        const count = (sql: string, ...args: number[]) => this.db.prepare<number[], { n: number }>(sql).get(...args)!.n
        const rows = this.db.prepare(`SELECT id, action AS kind, CAST(target AS INTEGER) AS status, created_at AS time
            FROM audit WHERE id < ? AND created_at >= ? ORDER BY id DESC LIMIT ?`).all(before, cutoff(), limit + 1)
        const events = rows.slice(0, limit).map(row => eventSchema.parse(row))
        return {
            releaseVersion, storageVersion, events, next: rows.length > limit ? events.at(-1)?.id : undefined,
            sessions: count("SELECT count(*) AS n FROM sessions WHERE expires_at > ?", Date.now()),
            databaseUnknown: count("SELECT count(*) AS n FROM database_approvals WHERE state='unknown'"),
            apiUnresolved: count("SELECT count(*) AS n FROM api_dispatch WHERE state IN ('accepted','unknown')"),
            auditIncomplete: this.#incomplete,
        }
    }
}
