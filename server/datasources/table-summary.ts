import { WORKSPACE_QUERY_ROW_LIMIT, type TableSummary } from "../../shared/schemas/table-query.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { TableInfo } from "./contracts.js"
import type { sqlDialect } from "./dialects/sql.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { invalidParams } from "./filter-values.js"
import { aggregateType, isDateTime } from "./query-binding.js"

const functions = { sum: "SUM", avg: "AVG", min: "MIN", max: "MAX" }

/** Keep microseconds and the database's timezone representation out of JS Date.
 * MySQL also compares a BIGINT/DECIMAL with a text parameter as a lossy double. */
export function groupTextScalar(field: string, columnType: string, engine: DatasourceEngine) {
    const temporal = isDateTime(columnType) && columnType.trim().toLowerCase() !== "date"
    if (engine === "postgresql" && temporal) return `CAST(${field} AS TEXT)`
    if (engine === "mysql" && (temporal || /^(?:bigint|numeric|decimal|dec)\b/i.test(columnType.trim()))) {
        return `CAST(${field} AS CHAR)`
    }
}

/** Aggregate the authorized output projection after filtering and grouping, before any display pagination. */
export function tableSummarySql(
    summary: TableSummary, projection: string, output: TableInfo, engine: DatasourceEngine,
    { quote, selectHint }: ReturnType<typeof sqlDialect>, pageInfo: boolean,
) {
    const column = (field?: string) => {
        const item = output.columns.find((entry) => entry.name === field)
        if (!item) invalidParams("汇总字段不在表格结果内。")
        return item
    }
    const comparable = (field?: string) => {
        const item = column(field)
        if (!datasourceFieldType(item.type, engine) && !isDateTime(item.type) && item.type.toLowerCase() !== "uuid") {
            invalidParams("此字段类型不支持分组或去重计数。")
        }
        return { expression: `r.${quote(item.name)}`, type: item.type }
    }
    let expression = "COUNT(*)"
    if (summary.fn === "distinct") {
        expression = `COUNT(DISTINCT ${comparable(summary.field).expression})`
    } else if (summary.fn !== "count") {
        const field = column(summary.field)
        aggregateType(summary.fn, field, engine)
        expression = `${functions[summary.fn]}(r.${quote(field.name)})`
    }
    const total = `${expression} AS ${quote("value")} FROM (SELECT ${projection}) AS r`
    if (!summary.groupBy) return `SELECT${selectHint} ${total}`
    const { expression: group, type } = comparable(summary.groupBy)
    const scalar = groupTextScalar(group, type, engine) ?? group
    const limit = WORKSPACE_QUERY_ROW_LIMIT + Number(pageInfo)
    return `SELECT${selectHint} ${scalar} AS ${quote("group")}, ${total} GROUP BY ${group} ORDER BY ${group} LIMIT ${limit}`
}
