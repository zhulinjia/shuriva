import Database from "better-sqlite3"
import { lstatSync, realpathSync } from "node:fs"
import { ServiceError } from "../../errors.js"
import { preflightError } from "../adapters/preflight.js"
import { executeStatement, prepareStatement } from "../adapters/sqlite-statement.js"
import { finishJob, receiveJob } from "../sqlite-ipc.js"
import type { ApiSnapshotJob } from "./snapshot.js"

const types = { string: "TEXT", integer: "INTEGER", boolean: "BOOLEAN", number: "REAL" } as const

function write(db: Database.Database, job: Extract<ApiSnapshotJob, { fields: unknown }>) {
    const columns = ["__pos INTEGER PRIMARY KEY", ...job.fields.map((field, i) => "c" + i + " " + types[field.type])]
    db.exec("CREATE TABLE IF NOT EXISTS records (" + columns.join(", ") + ")")
    if (job.kind === "empty") return
    const insert = db.prepare("INSERT INTO records VALUES (" + columns.map(() => "?").join(", ") + ")")
    for (const [i, row] of job.rows.entries()) {
        const values = job.fields.map(({ key }) => {
            const value = row[key]
            return typeof value === "boolean" ? Number(value) : value
        })
        insert.run(job.start + i, ...values)
    }
}

function execute(job: ApiSnapshotJob) {
    if (job.kind !== "empty") {
        const file = lstatSync(job.path)
        if (!file.isFile() || file.nlink !== 1 || realpathSync(job.path) !== job.path) throw new Error("Invalid snapshot file")
    }
    const db = job.kind === "empty" ? new Database(":memory:") :
        new Database(job.path, { fileMustExist: true, readonly: job.kind !== "append", timeout: 5000 })
    try {
        if (job.kind === "append") return db.transaction(() => write(db, job)).immediate()
        if (job.kind === "empty") write(db, job)
        return job.kind === "execute" ? executeStatement(db, job.query, job.expectedFields) : prepareStatement(db, job.query)
    } finally {
        db.close()
    }
}

const job = await receiveJob<ApiSnapshotJob>()
try {
    finishJob({ result: execute(job) })
} catch (error) {
    const safe = job.kind === "empty" ? preflightError(error) : error
    finishJob({ error: true, reason: safe instanceof ServiceError ? safe.reason : undefined,
        diagnostic: safe instanceof ServiceError && safe.reason === "sql_invalid" ? safe.message : undefined })
}
