import type Database from "better-sqlite3"
import { localTimestamp } from "../../../shared/calendar-days.js"

// SQLite's localtime uses the OS C library, which can disagree with Node's
// IANA calendar on Windows. Only explicitly zoned values need conversion.
export function registerSqliteCalendar(db: Database.Database) {
    // Only verified file/API datetime columns use this sort key. Keep the original display value.
    db.function("shuriva_instant", { deterministic: true, directOnly: true }, (value: unknown) => {
        if (typeof value !== "string") return null
        const instant = new Date(value.replace(" ", "T"))
        if (!Number.isFinite(instant.getTime())) return null
        // Date resolves the offset to UTC but only retains milliseconds. Keep finer digits for ORDER BY.
        const fraction = /\.\d{3}(\d*[1-9])/.exec(value)?.[1] ?? ""
        return instant.toISOString().slice(0, -1) + fraction
    })
    db.function("shuriva_local_time", { deterministic: true, directOnly: true }, (seconds: unknown) => {
        if (typeof seconds !== "number" && typeof seconds !== "bigint") return null
        const instant = new Date(Number(seconds) * 1000)
        return Number.isFinite(instant.getTime()) ? localTimestamp(instant) : null
    })
}
