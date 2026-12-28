import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import { conditions, type Condition } from "./mutation.js"
import { columnName, limitClause } from "./projection.js"
import { identifier, list, literal, node, parseRead, reject } from "./syntax.js"
import { unavailableWrite } from "./write-plan.js"

// No rows are fetched and no SELECT text is appended to a write. Reject any
// shape whose eligible keys cannot be checked again by the writer under lock.
export function recordConditions(query: WorkspaceQuery, engine: DatasourceEngine): Condition[] {
    if (!query.sql || !query.identity || !query.fields.includes(query.identity) || query.filters.length ||
        query.timeAxis || query.api || query.offset) unavailableWrite()
    try {
        const statement = node(parseRead(query.sql, engine), "type columns from into where distinct orderby limit")
        const distinct = statement.distinct
        if (statement.type !== "select" || limitClause(statement.limit) ||
            (distinct && (typeof distinct !== "object" || node(distinct, "type").type)) ||
            (statement.into && Object.values(node(statement.into)).some(v => v != null))) reject()
        const source = node(list(statement.from, 1)[0], "table as")
        if (source.table !== query.table) reject()
        const alias = identifier(source.as ?? source.table)
        const field = (item: unknown) => {
            const ref = node(item)
            if (ref.table && ref.table !== alias) reject()
            return columnName(ref, engine) ?? reject()
        }
        const columns = list(statement.columns)
        if (columns.length !== query.fields.length) reject()
        for (const [i, item] of columns.entries()) {
            const column = node(item, "type expr as")
            const name = field(column.expr)
            if (name !== query.fields[i] || (column.as != null && column.as !== name)) reject()
        }
        const used = new Set<string>()
        const result = statement.where ? conditions(statement.where, {
            field,
            scalar(item) {
                if (node(item).type !== "param") return literal(item)
                const name = identifier(node(item, "type value parentheses").value)
                if (!query.parameters || !Object.hasOwn(query.parameters, name)) reject()
                used.add(name)
                return query.parameters[name]!
            },
        }) : []
        if (Object.keys(query.parameters ?? {}).some(key => !used.has(key))) reject()
        return result
    } catch {
        unavailableWrite()
    }
}
