import { grainSeconds, isClockUnit, type ClockUnit } from "../../../shared/time-grain.js"
import { localDay, localTimestamp } from "../../../shared/calendar-days.js"
import type { TimeBoundary } from "../query-period.js"
import { isApiEngine, type DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { ServiceError } from "../../errors.js"
import type { ChartTimeUnit } from "../../../shared/schemas/workspace-query.js"
import type { Datasource } from "../contracts.js"

type SqlDialect = {
    quote: (name: string) => string
    parameter: (index: number) => string
    textType: "TEXT" | "CHAR"
    selectHint: string
    tieBreakers: (expression: string) => string[]
    page: (count: number, offset?: number) => string
    timeBucket: (expression: string, unit: ChartTimeUnit) => string
}

// Both the parsed SELECT and its outer result window supply validated row counts.
function limitOffset(count: number, offset?: number) {
    return "LIMIT " + count + (offset === undefined ? "" : " OFFSET " + offset)
}

function quoteStandard(name: string) {
    return '"' + name.replaceAll('"', '""') + '"'
}

function sqliteHasZone(field: string) {
    const value = `RTRIM(${field}, CHAR(9,10,11,12,13,32))`
    return `(${value} GLOB '*[Zz]' OR ${value} GLOB '*[+-][0-9][0-9]:[0-9][0-9]')`
}

// Only registered divisors of a local hour/minute/day reach this compiler.
// Never floor the Unix epoch: local boundaries may have fractional-hour offsets.
function clockPart(unit: ClockUnit) {
    const seconds = grainSeconds(unit)
    if (seconds >= 3600) return { part: "hour", step: seconds / 3600, prefix: "%Y-%m-%d ", suffix: ":00:00", sqlite: "%H", mysql: "%H", pg: "HH24:00:00" }
    if (seconds >= 60) return { part: "minute", step: seconds / 60, prefix: "%Y-%m-%d %H:", suffix: ":00", sqlite: "%M", mysql: "%i", pg: "HH24:MI:00" }
    return { part: "second", step: seconds, prefix: "%Y-%m-%d %H:%M:", suffix: "", sqlite: "%S", mysql: "%s", pg: "HH24:MI:SS" }
}

const sqlite: SqlDialect = {
    quote: quoteStandard,
    parameter: () => "?",
    textType: "TEXT",
    selectHint: "",
    tieBreakers: (field) => [`typeof(${field})`, `CAST(${field} AS BLOB)`],
    page: limitOffset,
    timeBucket(source, unit) {
        // Only an explicit zone represents an instant. A local wall date must not shift.
        const field = `(CASE WHEN ${sqliteHasZone(source)} THEN shuriva_local_time(UNIXEPOCH(${source})) ELSE ${source} END)`
        if (isClockUnit(unit)) {
            const { prefix, suffix, sqlite, step } = clockPart(unit)
            if (step === 1) return `STRFTIME('${prefix}${sqlite}${suffix}', ${field})`
            const part = `CAST(STRFTIME('${sqlite}', ${field}) AS INTEGER)`
            return `(STRFTIME('${prefix}', ${field}) || PRINTF('%02d${suffix}', (${part} / ${step}) * ${step}))`
        }
        switch (unit) {
            case "day": return `DATE(${field})`
            case "week": return `DATE(${field}, '-6 days', 'weekday 1')`
            case "month": return `DATE(${field}, 'start of month')`
            case "quarter": {
                const offset = `((CAST(STRFTIME('%m', ${field}) AS INTEGER) - 1) % 3)`
                return `DATE(${field}, 'start of month', '-' || ${offset} || ' months')`
            }
            case "year": return `DATE(${field}, 'start of year')`
        }
    },
}

// Imported file snapshots run on SQLite. Their lookup permissions remain a query-level rule.
const dialects = {
    sqlite,
    file: sqlite,
    postgresql: {
        quote: quoteStandard,
        parameter: (index) => `$${index}`,
        textType: "TEXT",
        selectHint: "",
        tieBreakers: (field) => [`CAST(${field} AS TEXT) COLLATE "C"`],
        page: limitOffset,
        timeBucket(field, unit) {
            if (unit === "day") return `CAST(${field} AS DATE)`
            // Use the session's calendar for timestamptz. A timestamp without a zone keeps its own wall time.
            const timestamp = `CAST(${field} AS TIMESTAMP)`
            if (isClockUnit(unit)) {
                const { part, step, pg } = clockPart(unit)
                const rounded = step === 1 ? timestamp
                    : `(${timestamp} - MOD(FLOOR(EXTRACT(${part} FROM ${timestamp}))::integer, ${step}) * INTERVAL '1 ${part}')`
                return `TO_CHAR(${rounded}, 'YYYY-MM-DD ${pg}')`
            }
            const part = { week: "week", month: "month", quarter: "quarter", year: "year" }[unit]
            return `TO_CHAR(DATE_TRUNC('${part}', ${timestamp}), 'YYYY-MM-DD')`
        },
    },
    mysql: {
        quote: (name) => "`" + name.replaceAll("`", "``") + "`",
        parameter: () => "?",
        textType: "CHAR",
        selectHint: " /*+ MAX_EXECUTION_TIME(5000) */",
        tieBreakers: (field) => [`CAST(${field} AS BINARY)`],
        page: limitOffset,
        timeBucket(field, unit) {
            if (isClockUnit(unit)) {
                const { part, step, prefix, suffix, mysql } = clockPart(unit)
                const rounded = step === 1 ? field : `DATE_SUB(${field}, INTERVAL MOD(${part}(${field}), ${step}) ${part})`
                return `DATE_FORMAT(${rounded}, '${prefix.replace("%M", "%i")}${mysql}${suffix}')`
            }
            switch (unit) {
                case "day": return `DATE(${field})`
                case "week": return `DATE_SUB(DATE(${field}), INTERVAL WEEKDAY(${field}) DAY)`
                case "month": return `DATE_FORMAT(${field}, '%Y-%m-01')`
                case "quarter": return `DATE_FORMAT(DATE_SUB(${field}, INTERVAL MOD(MONTH(${field}) - 1, 3) MONTH), '%Y-%m-01')`
                case "year": return `DATE_FORMAT(${field}, '%Y-01-01')`
            }
        },
    },
} satisfies Record<Datasource["engine"], SqlDialect>

export function queryDialect(engine: DatasourceEngine) {
    if (isApiEngine(engine)) throw new ServiceError("forbidden", "此数据源不支持 SQL。")
    return dialects[engine]
}

export function quoteIdentifier(name: string, engine: DatasourceEngine) {
    return queryDialect(engine).quote(name)
}

export function zonedTimestamp(engine: Datasource["engine"], type: string) {
    return engine === "mysql" ? /^timestamp\b/i.test(type.trim())
        : engine === "postgresql" && /^(timestamptz|timestamp with time zone)/i.test(type.trim())
}

// A date without a zone uses source wall time. Zoned timestamps represent
// instants. All values are bound parameters, including both SQLite branches.
export function periodBoundary(engine: Datasource["engine"], boundary: TimeBoundary, field: string,
    operator: ">=" | "<", bind: (value: string | number) => string) {
    const { type, instant, precise } = boundary
    const wall = boundary.wall ?? (precise ? localTimestamp(instant) : localDay(instant))
    if (engine === "sqlite" || engine === "file") {
        const zoned = sqliteHasZone(field)
        const utc = `JULIANDAY(${field}) ${operator} JULIANDAY(${bind(instant.toISOString())})`
        const local = precise ? `JULIANDAY(${field}) ${operator} JULIANDAY(${bind(wall)})` : `DATE(${field}) ${operator} ${bind(wall)}`
        return `(CASE WHEN ${zoned} THEN ${utc} ELSE ${local} END)`
    }
    if (zonedTimestamp(engine, type)) {
        return engine === "mysql"
            ? `${field} ${operator} FROM_UNIXTIME(${bind(instant.getTime() / 1000)})`
            : `${field} ${operator} ${bind(instant.toISOString())}`
    }
    // Promote a DATE to local midnight before comparing. Otherwise a DATE
    // parameter inferred by the driver can discard the time on the boundary.
    if (precise && /^date\b/i.test(type.trim())) {
        const timestamp = engine === "mysql" ? "DATETIME(3)" : "TIMESTAMP"
        return `CAST(${field} AS ${timestamp}) ${operator} ${bind(wall)}`
    }
    return `${field} ${operator} ${bind(wall)}`
}

export function sqlDialect(source: Datasource) {
    const dialect = queryDialect(source.engine)
    const qualifier = source.engine === "postgresql" ? dialect.quote(source.config.schema) + "." : ""
    return { ...dialect, qualifier, day: (field: string) => dialect.timeBucket(field, "day") }
}
