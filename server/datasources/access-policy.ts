import { canAggregate, canRead, fieldPolicy, hasAccessPolicy, tablePolicy, type SourceAccess, type TableAccess } from "../../shared/schemas/source-access.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { TableQueryParams } from "../../shared/schemas/table-query.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { QueryParameter, QueryRow, TableInfo } from "./contracts.js"
import type { QueryRelation } from "./query-relations.js"
import { queryDialect } from "./dialects/sql.js"
import { datasourceFieldType } from "./field-capabilities.js"
import { ServiceError } from "../errors.js"

export function restricted(): never {
    throw new ServiceError("forbidden", "数据源权限不允许本次操作，请检查表、字段和行范围。")
}

// A rename must not silently reset a protected table or column to open access.
export function effectiveAccess(access: SourceAccess | undefined, tables: readonly TableInfo[], engine: DatasourceEngine) {
    if (!hasAccessPolicy(access)) return access
    for (const rule of access.tables) {
        const table = tables.find(t => t.name === rule.name)
        if (!table || rule.columns?.some(f => !table.columns.some(c => c.name === f.name)) ||
            (rule.row && !table.columns.some(c => c.name === rule.row?.field))) {
            throw new ServiceError("forbidden", "数据结构已变化，原权限无法匹配，请先在数据源中核对并修订权限。")
        }
        if (rule.row) rowPredicate({ tables: [{ name: rule.name, row: rule.row }] }, table, engine, () => "?")
    }
    const rules = new Map(access.tables.map(t => [t.name, t]))
    for (const table of tables) {
        const current = tablePolicy(access, table.name)
        if (current) rules.set(table.name, current)
        if (table.partitioned) {
            rules.set(table.name, { name: table.name, ...current, read: false })
            continue
        }
        const implicit = table.columns.filter(c => c.generated && fieldPolicy(current, c.name)?.read !== true)
        if (!implicit.length) continue
        const columns = new Map(current?.columns?.map(c => [c.name, c]))
        for (const c of implicit) columns.set(c.name, { name: c.name, visible: false, read: false })
        rules.set(table.name, { name: table.name, ...current, columns: [...columns.values()] })
    }
    return { ...access, tables: [...rules.values()] }
}

// Validation uses operation flags only. Never put private row predicates in generation state.
export function validationAccess(access: SourceAccess | undefined, tables: readonly TableInfo[], engine: DatasourceEngine) {
    const effective = effectiveAccess(access, tables, engine)
    if (!hasAccessPolicy(effective)) return undefined
    return { ...effective, tables: effective.tables.map(rule => ({ ...rule, row: undefined })) }
}

export function policyTable(access: SourceAccess | undefined, name: string) {
    const rule = tablePolicy(access, name)
    if (!canRead(rule)) restricted()
    return rule
}

// PostgreSQL privileges on a parent do not authorize implicit scans of its children.
export function physicalTable(engine: DatasourceEngine, qualifier: string, table: TableInfo, access?: SourceAccess) {
    const scoped = engine === "postgresql" && hasAccessPolicy(access) && table.kind !== "view"
    if (scoped && table.partitioned) throw new ServiceError("forbidden", "启用数据权限后请直接查询已授权的分区。")
    return (scoped ? "ONLY " : "") + qualifier + queryDialect(engine).quote(table.name)
}

// Apply a server-owned predicate at each physical scan, before joins, windows and aggregation.
export function rowPredicate(access: SourceAccess | undefined, table: TableInfo, engine: DatasourceEngine,
    bind: (value: QueryParameter) => string, prefix = "") {
    const scope = policyTable(access, table.name)?.row
    if (!scope) return
    const column = table.columns.find(c => c.name === scope.field)
    if (!column) restricted()
    const type = datasourceFieldType(column.type, engine)
    const name = prefix + queryDialect(engine).quote(column.name)
    const value = bind(scope.value)
    if (typeof scope.value === "number" && type === "integer") {
        return engine === "file" || engine === "sqlite" ? `typeof(${name})='integer' AND ${name}=${value}` : name + "=" + value
    }
    if (typeof scope.value !== "string" || type !== "text") restricted()
    if (engine === "mysql") return `CAST(${name} AS BINARY)=CAST(${value} AS BINARY)`
    if (engine === "postgresql") return `CAST(${name} AS TEXT) COLLATE "C"=${value}`
    return `typeof(${name})='text' AND ${name} COLLATE BINARY=${value}`
}

export function checkAccessConfig(access: SourceAccess | undefined, tables: TableInfo[], engine: DatasourceEngine) {
    for (const item of access?.tables ?? []) {
        const table = tables.find(t => t.name === item.name)
        if (!table || item.columns?.some(f => !table.columns.some(c => c.name === f.name))) restricted()
        if (item.row) rowPredicate({ tables: [{ name: item.name, row: item.row }] }, table, engine, () => "?")
    }
}

type Use = "display" | "sort" | "filter" | "aggregate" | "join" | "sql"
export function allowField(table: TableAccess | undefined, name: string, use: Use) {
    const field = fieldPolicy(table, name)
    if (use === "aggregate") {
        if (!canAggregate(table, field)) restricted()
    } else {
        if (!canRead(table, field) || (field?.mask && use !== "display")) restricted()
        if ((use === "filter" || use === "join" || use === "sql") && field?.filter === false) restricted()
        if ((use === "sort" || use === "sql") && field?.sort === false) restricted()
        if (use === "sql" && field?.aggregate === false) restricted()
    }
    return field
}

export function guardJoin(access: SourceAccess, fromTable: string, from: string, toTable: string, to: string) {
    allowField(policyTable(access, fromTable), from, "join")
    allowField(policyTable(access, toTable), to, "join")
}

export function guardRead(access: SourceAccess, query: WorkspaceQuery, relation?: QueryRelation, options?: TableQueryParams) {
    const lookup = relation?.toTable
    if (relation) for (const key of relation.mappings) {
        if (!key.to) restricted()
        guardJoin(access, query.table, key.from, relation.toTable, key.to)
    }
    const base = policyTable(access, query.table)
    const target = lookup ? policyTable(access, lookup) : undefined
    const masks = new Map<string, "partial" | "full">()
    const input = (name: string, use: Use) => {
        const other = query.lookup?.fields.find(f => f.as === name)
        if (other && !lookup) restricted()
        return allowField(other ? target : base, other?.field ?? name, use)
    }
    const check = (name: string, use: Use) => {
        const derived = query.aggregates?.find(a => a.as === name)
        if (derived) {
            // COUNT(*) reads authorized rows, never a column named "*".
            if (derived.fn === "countRows") return
            const f = input(derived.field, "aggregate")
            if ((use === "filter" && f?.filter === false) || (use === "sort" && f?.sort === false)) restricted()
            return
        }
        const key = query.timeBucket?.as === name ? query.timeBucket.field : name
        const column = input(key, use)
        if (column?.mask) masks.set(name, column.mask)
    }
    if (query.timeBucket) check(query.timeBucket.field, "aggregate")
    for (const field of query.fields) check(field, "display")
    for (const field of query.distinct ? query.fields : query.groupBy ?? []) {
        check(field, "filter")
        check(field, "aggregate")
    }
    for (const { field, fn } of query.aggregates ?? []) {
        if (fn === "countRows") continue
        const policy = input(field, "aggregate")
        if (policy?.read === false && (fn === "min" || fn === "max")) restricted()
    }
    for (const { field } of [...query.filters, ...(query.having ?? [])]) check(field, "filter")
    for (const field of options?.search?.fields ?? []) check(field, "filter")
    for (const group of options?.where?.groups ?? []) for (const rule of group.rules) check(rule.field, "filter")
    for (const sort of options?.sorts ?? []) check(sort.field, "sort")
    if (query.orderBy) check(query.orderBy.field, "sort")
    return masks
}

type Projection = ReturnType<typeof import("./query-binding.js").resolveQueryTable>

export function tableCapabilities(access: SourceAccess, query: WorkspaceQuery, projection: Projection) {
    const hidden: string[] = []
    const filter: string[] = []
    const sort: string[] = []
    for (const field of query.fields) {
        const measure = query.aggregates?.find(a => a.as === field)
        if (measure?.fn === "countRows") continue
        const origin = measure?.field ?? (query.timeBucket?.as === field ? query.timeBucket.field : field)
        const mapped = query.lookup?.fields.find(f => f.as === origin)
        const sql = projection.dataset?.origins.get(field)
        const table = sql?.table ?? (mapped ? projection.relation?.toTable : query.table)
        const rule = fieldPolicy(table ? tablePolicy(access, table) : undefined, sql?.field ?? mapped?.field ?? origin)
        if (rule?.defaultVisible === false) hidden.push(field)
        if (rule?.mask || rule?.filter === false) filter.push(field)
        if (rule?.mask || rule?.sort === false) sort.push(field)
    }
    return {
        ...(hidden.length ? { defaultHidden: hidden } : {}),
        ...(filter.length || sort.length ? { disabledFields: { filter, sort } } : {}),
    }
}

export function maskResults(rows: QueryRow[], masks: ReadonlyMap<string, "partial" | "full">) {
    for (const row of rows) for (const [field, mode] of masks) {
        if (!Object.hasOwn(row, field) || row[field] == null) continue
        const value = typeof row[field] === "string" ? Array.from(row[field]) : []
        row[field] = mode === "partial" && value.length > 4 ? value[0] + "***" + value.at(-1) : "***"
    }
}

export function exportColumns(access: SourceAccess | undefined, query: WorkspaceQuery, granted: readonly string[]) {
    return query.fields.filter(name => granted.includes(name) && canUseOutput(access, query, name, "export"))
}

export function canUseOutput(access: SourceAccess | undefined, query: WorkspaceQuery, field: string, use: "script" | "export" | "aggregate" | "filter",
    projection?: ReturnType<typeof import("./query-binding.js").resolveQueryTable>) {
    if (!hasAccessPolicy(access)) return true
    function permitted(name: string, fields: Iterable<string>) {
        const table = policyTable(access, name)
        if (use === "export" && table?.export === false) return false
        for (const item of fields) {
            const column = fieldPolicy(table, item)
            if (use === "aggregate" && !canAggregate(table, column)) return false
            if (use === "filter" && !canRead(table, column)) return false
            if ((!canRead(table, column) && (use === "export" || !canAggregate(table, column))) || column?.mask || column?.[use] === false) return false
        }
        return true
    }
    if (query.sql) {
        const inputs = projection?.dataset?.dependencies
        return !!inputs && [...inputs].every(([name, fields]) => permitted(name, fields))
    }
    const measure = query.aggregates?.find(a => a.as === field)
    if (measure?.fn === "countRows") return permitted(query.table, [])
    const origin = measure?.field ?? (query.timeBucket?.as === field ? query.timeBucket.field : field)
    const other = query.lookup?.fields.find(f => f.as === origin)
    if (other) return !!projection?.relation && permitted(projection.relation.toTable, [other.field])
    return permitted(query.table, [origin])
}
