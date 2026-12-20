import type Database from "better-sqlite3"
import { localTimestamp } from "../../../shared/calendar-days.js"

// SQLite's localtime uses the OS C library, which can disagree with Node's
// IANA calendar on Windows. Only explicitly zoned values need conversion.
export function registerSqliteCalendar(db: Database.Database) {
    db.function("shuriva_local_time", { deterministic: true, directOnly: true }, (seconds: unknown) => {
        if (typeof seconds !== "number" && typeof seconds !== "bigint") return null
        const instant = new Date(Number(seconds) * 1000)
        return Number.isFinite(instant.getTime()) ? localTimestamp(instant) : null
    })
}
