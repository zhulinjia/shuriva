import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { Datasource } from "../contracts.js"

type SqlDialect = {
    quote: (name: string) => string
    parameter: (index: number) => string
    textType: "TEXT" | "CHAR"
    selectHint: string
    tieBreakers: (expression: string) => string[]
    day: (expression: string) => string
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
    day: (field) => `DATE(${field})`,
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
        day: (field) => `CAST(${field} AS DATE)`,
    },
    mysql: {
        quote: (name) => "`" + name.replaceAll("`", "``") + "`",
        parameter: () => "?",
        textType: "CHAR",
        selectHint: " /*+ MAX_EXECUTION_TIME(5000) */",
        tieBreakers: (field) => [`CAST(${field} AS BINARY)`],
        day: (field) => `DATE(${field})`,
    },
} satisfies Record<DatasourceEngine, SqlDialect>

export function quoteIdentifier(name: string, engine: DatasourceEngine) {
    return dialects[engine].quote(name)
}

export function sqlDialect(source: Datasource) {
    const dialect = dialects[source.engine]
    const qualifier = source.engine === "postgresql" ? dialect.quote(source.config.schema) + "." : ""
    return { ...dialect, qualifier }
}
