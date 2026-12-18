import { receiveJob, finishJob } from "../sqlite-ipc.js"
import { once } from "node:events"
import Database from "better-sqlite3"
import { checkSizes, snapshot, type Snapshot, type WritePlan } from "./write-plan.js"

const { path, plan, approval, visible } = await receiveJob<{
    path: string; plan: WritePlan; approval?: { count: number; digest: string }; visible: string[]
}>()
const db = new Database(path, { readonly: !approval, fileMustExist: true, timeout: 2500 })
let outcome: { result: Snapshot } | { refused: true }
try {
    db.pragma("trusted_schema = OFF")
    db.pragma("foreign_keys = ON")
    db.exec(approval ? "BEGIN IMMEDIATE" : "BEGIN")
    const table = db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?").get(plan.table)
    const triggers = db.prepare("SELECT 1 FROM sqlite_schema WHERE tbl_name=? COLLATE NOCASE AND type='trigger'").get(plan.table)
    const cascade = plan.operation !== "insert" && db.prepare(`SELECT 1 FROM sqlite_schema s, pragma_foreign_key_list(s.name) k
        WHERE s.type='table' AND k."table"=? COLLATE NOCASE AND
        (k.on_delete NOT IN ('NO ACTION','RESTRICT') OR k.on_update NOT IN ('NO ACTION','RESTRICT')) LIMIT 1`).get(plan.table)
    const generated = db.prepare("SELECT 1 FROM pragma_table_xinfo(?) WHERE hidden != 0").get(plan.table)
    if (!table || triggers || cascade || generated) throw new Error()
    if (plan.sizeCheck) checkSizes(db.prepare(plan.sizeCheck.sql).all(...plan.sizeCheck.parameters))
    const read = plan.select
    const rows = read ? db.prepare(read.sql).safeIntegers().all(...read.parameters) : []
    const current = snapshot(rows, plan, visible)
    if (approval) {
        if (current.digest !== approval.digest) throw new Error()
        const { changes } = db.prepare(plan.change.sql).run(...plan.change.parameters)
        if (changes !== approval.count) throw new Error()
        const answer = once(process, "message")
        process.send!({ check: true })
        if ((await answer)[0] !== true) throw new Error()
        db.exec("COMMIT")
    } else db.exec("ROLLBACK")
    outcome = { result: current }
} catch {
    if (db.inTransaction) db.exec("ROLLBACK")
    outcome = { refused: true }
} finally {
    db.close()
}
// An IPC failure after COMMIT must leave the receipt unknown.
finishJob(outcome)
