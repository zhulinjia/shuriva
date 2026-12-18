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
    timeBucket: (expression: string, unit: ChartTimeUnit) => string
}

function quoteStandard(name: string) {
    return '"' + name.replaceAll('"', '""') + '"'
}

const sqlite: SqlDialect = {
    quote: quoteStandard,
    parameter: () => "?",
    textType: "TEXT",
    selectHint: "",
    tieBreakers: (field) => [`typeof(${field})`, `CAST(${field} AS BLOB)`],
    timeBucket(field, unit) {
        switch (unit) {
            case "hour": return `STRFTIME('%Y-%m-%d %H:00:00', ${field})`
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
        timeBucket(field, unit) {
            if (unit === "day") return `CAST(${field} AS DATE)`
            // Use the session's calendar for timestamptz. A timestamp without a zone keeps its own wall time.
            const timestamp = `CAST(${field} AS TIMESTAMP)`
            if (unit === "hour") return `TO_CHAR(${timestamp}, 'YYYY-MM-DD HH24:00:00')`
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
        timeBucket(field, unit) {
            switch (unit) {
                case "hour": return `DATE_FORMAT(${field}, '%Y-%m-%d %H:00:00')`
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

export function sqlDialect(source: Datasource) {
    const dialect = queryDialect(source.engine)
    const qualifier = source.engine === "postgresql" ? dialect.quote(source.config.schema) + "." : ""
    return { ...dialect, qualifier, day: (field: string) => dialect.timeBucket(field, "day") }
}
