import { fieldPolicy, tablePolicy, type SourceAccess, type TableAccess } from "../../shared/schemas/source-access.js"
import { aiFieldSelection, selectableTable } from "../../shared/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { TableInfo } from "./contracts.js"
import { queryDialect } from "./dialects/sql.js"
import { ServiceError } from "../errors.js"

export function restricted(): never {
    throw new ServiceError("forbidden", "当前来源未授权所需的表或字段，请核对数据源设置。")
}

export function checkAccessConfig(access: SourceAccess, tables: readonly TableInfo[]) {
    if (access?.version !== 3) restricted()
    const available = new Map(tables.map(table => [table.name, table]))
    for (const rule of access.tables) {
        const table = available.get(rule.name)
        if (!table || !selectableTable(table)) restricted()
        const fields = new Set(table.columns.map(column => column.name))
        if (rule.columns.some(column => !fields.has(column.name))) restricted()
    }
}

export function effectiveAccess(access: SourceAccess, tables: readonly TableInfo[]) {
    checkAccessConfig(access, tables)
    return access
}

// A model-generated reference must be visible in the current catalog, including COUNT(*).
export function validationAccess(access: SourceAccess, tables: readonly TableInfo[]): SourceAccess {
    checkAccessConfig(access, tables)
    const selected = aiFieldSelection(access, tables)
    return { version: 3, tables: access.tables.flatMap(({ name, columns }) => {
        const visible = columns.filter(column => selected(name, column.name))
        return visible.length ? [{ name, columns: visible }] : []
    }) }
}

export function policyTable(access: SourceAccess | undefined, name: string) {
    return tablePolicy(access, name) ?? restricted()
}

export function allowField(table: TableAccess | undefined, name: string) {
    return fieldPolicy(table, name) ?? restricted()
}

// A grant on a PostgreSQL table does not authorize implicit access to its children.
export function physicalTable(engine: DatasourceEngine, qualifier: string, table: TableInfo) {
    const only = engine === "postgresql" && table.kind !== "view"
    if (only && table.partitioned) throw new ServiceError("forbidden", "请直接查询已授权的分区。")
    return (only ? "ONLY " : "") + qualifier + queryDialect(engine).quote(table.name)
}

export function guardJoin(access: SourceAccess, fromTable: string, from: string, toTable: string, to: string) {
    allowField(policyTable(access, fromTable), from)
    allowField(policyTable(access, toTable), to)
}

// An operation grant names physical columns. Only a validated direct, same-name projection
// may represent one of those columns in a saved table action.
export function exportColumns(access: SourceAccess | undefined, query: WorkspaceQuery, granted: readonly string[]) {
    const table = policyTable(access, query.table)
    return query.fields.filter(name => granted.includes(name) && !!fieldPolicy(table, name))
}

type Projection = ReturnType<typeof import("./query-binding.js").resolveQueryTable>

export function canUseOutput(access: SourceAccess | undefined, query: WorkspaceQuery, field: string, projection?: Projection) {
    if (!query.fields.includes(field)) return false
    if (!query.sql) return !!fieldPolicy(tablePolicy(access, query.table), field)
    const inputs = projection?.dataset?.dependencies
    if (!inputs?.size) return false
    for (const [name, columns] of inputs) {
        const table = tablePolicy(access, name)
        if (!table) return false
        for (const column of columns) if (!fieldPolicy(table, column)) return false
    }
    return true
}
