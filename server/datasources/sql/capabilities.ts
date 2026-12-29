import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { SQL_TEXT_LIMIT } from "../../../shared/schemas/workspace-query.js"

// These describe the SQL accepted by the compiler. A source still needs an
// authorized binding, confirmed relationships and a successful driver check.
export const sqlLimits = {
    maxLength: SQL_TEXT_LIMIT, tokens: 800, parenthesesDepth: 16,
    selectDepth: 5, totalSelects: 16, ctesPerSelect: 5, sourcesPerSelect: 8, columnsPerSelect: 100,
    groupBy: 16, orderBy: 16, expressionDepth: 24, inList: 100, caseBranches: 16, functionArgs: 16,
    windowOrder: 8, windowPartition: 8, bindings: 500, limit: 10000, offset: 1000000,
}
export const sqlJoins: readonly string[] = ["INNER JOIN", "LEFT JOIN"]
export const sqlUnions: readonly string[] = ["union", "union all"]

// Return types are those inferred for component binding, not driver metadata.
type Outputs = Readonly<Record<string, "integer" | "numeric" | "date" | "timestamp" | "text" | "firstTypedInput" | "secondInput">>
const common = {
    LOWER: "text", UPPER: "text", LENGTH: "integer", TRIM: "text", COALESCE: "firstTypedInput", NULLIF: "firstTypedInput",
    ABS: "numeric", ROUND: "numeric", DATE: "date", REPLACE: "text", CONCAT: "text", SUBSTR: "text",
    CURRENT_DATE: "date", CURRENT_TIMESTAMP: "timestamp", CURRENT_TIME: "text",
} as const
const postgresql: Outputs = {
    ...common, DATE_TRUNC: "timestamp", DATE_PART: "numeric", TO_CHAR: "text", NOW: "timestamp", CHAR_LENGTH: "integer",
}
const mysql: Outputs = {
    ...common, DATE_FORMAT: "text", CURDATE: "date", DATE_SUB: "timestamp", DATE_ADD: "timestamp", DATEDIFF: "integer",
    YEAR: "integer", MONTH: "integer", DAY: "integer", NOW: "timestamp", IFNULL: "firstTypedInput", CHAR_LENGTH: "integer",
    TIMESTAMP: "timestamp", IF: "secondInput",
}
const sqlite: Outputs = {
    ...common, STRFTIME: "text", DATETIME: "timestamp", JULIANDAY: "numeric", UNIXEPOCH: "integer", IFNULL: "firstTypedInput",
}
const aggregates: Outputs = { SUM: "numeric", AVG: "numeric", COUNT: "integer", MIN: "firstTypedInput", MAX: "firstTypedInput" }
const windows: Outputs = {
    ROW_NUMBER: "integer", RANK: "integer", DENSE_RANK: "integer", LAG: "firstTypedInput", LEAD: "firstTypedInput",
}

export function sqlFunctions(engine: DatasourceEngine) {
    return {
        scalar: engine === "postgresql" ? postgresql : engine === "mysql" ? mysql : sqlite,
        aggregates, windows, aggregateFilter: engine !== "mysql",
    }
}
