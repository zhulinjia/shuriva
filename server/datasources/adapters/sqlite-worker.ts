import { registerSqliteCalendar } from "./sqlite-calendar.js"
import { readResultRows } from "../result-rows.js"
import { ServiceError } from "../../errors.js"
import Database from "better-sqlite3"
import { receiveJob, finishJob } from "../sqlite-ipc.js"
import type { DatasourceRelation, SchemaRead } from "../../../shared/schemas/datasource-metadata.js"
import { addWarning, MAX_COLUMNS, MAX_KEYS, MAX_TABLES } from "../metadata.js"
import type { SqliteJob } from "./sqlite.js"
import type { PreparedRead } from "../contracts.js"
import { preflightError } from "./preflight.js"

const job = await receiveJob<SqliteJob>()
const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`
type SqliteTable = { name: string; type: "table" | "view" | "unknown"; has_rowid: number }
type SqliteColumn = { name: string; type: string; hidden: number; notnull: number; pk: number; dflt_value: string | null }
type SqliteForeignKey = { id: number; seq: number; table: string; from: string; to: string | null }

// SQLite folds ASCII letters only. Non-ASCII case variants can be distinct tables or columns.
const identifierKey = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())

function readSchema(db: Database.Database, detailed: boolean): SchemaRead {
    const entries = db
        .prepare(
            `SELECT s.name, CASE WHEN p.type IN ('table', 'view') THEN p.type ELSE 'unknown' END AS type,
                    (p.type = 'table' AND p.wr = 0) AS has_rowid
             FROM sqlite_schema AS s JOIN pragma_table_list AS p ON p.schema = 'main' AND p.name = s.name
             WHERE s.type IN ('table', 'view') AND s.name NOT GLOB 'sqlite_*' ORDER BY s.name LIMIT ${MAX_TABLES + 1}`,
        )
        .all() as SqliteTable[]
    const schema: SchemaRead = { tables: [], warnings: [] }
    if (entries.length > MAX_TABLES) addWarning(schema.warnings, "tables_truncated", `表和视图超过 ${MAX_TABLES} 个，只显示部分结构。`)
    let columnCount = 0
    let indexBudget = MAX_KEYS
    const indexInfo = db.prepare<[string, number], { field: string | null; is_unique: number }>(
        `SELECT x.name AS field, (i."unique" AND NOT i.partial AND
          COUNT(*) OVER (PARTITION BY i.name) = 1) AS is_unique
          FROM pragma_index_list(?) i JOIN pragma_index_info(i.name) x LIMIT ?`,
    )
    for (const entry of entries.slice(0, MAX_TABLES)) {
        const columns = (db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(entry.name)})`).all() as SqliteColumn[]).filter(
            (column) => column.hidden !== 1,
        )
        const primaryKey = columns.filter((column) => column.pk)
        // A single INTEGER PRIMARY KEY without a separate PK index aliases the non-null rowid.
        const rowidKey = primaryKey.length === 1 && primaryKey[0]!.type.toUpperCase() === "INTEGER" &&
            !db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE origin = 'pk'").get(entry.name)
        const indexes = detailed && indexBudget >= 0 ? indexInfo.all(entry.name, indexBudget + 1) : []
        if (indexes.length > indexBudget && indexBudget >= 0)
            addWarning(schema.warnings, "keys_truncated", "索引数量超过限制，仅展示部分索引。")
        indexBudget -= indexes.length
        const indexed = new Set(indexes.map(i => i.field))
        const unique = new Set(indexes.filter(i => i.is_unique).map(i => i.field))
        const remaining = Math.max(0, MAX_COLUMNS - columnCount)
        if (columns.length > remaining) addWarning(schema.warnings, "columns_truncated", `字段超过 ${MAX_COLUMNS} 个，只显示部分结构。`)
        columnCount += columns.length
        const visible = columns.slice(0, remaining)
        const completePrimaryKey = primaryKey.every(column => visible.includes(column))
        const names = new Set(columns.map(column => identifierKey(column.name)))
        const rowidAlias = entry.has_rowid ? (["_rowid_", "rowid", "oid"] as const).find(name => !names.has(name)) : undefined
        schema.tables.push({
            name: entry.name,
            kind: entry.type,
            ...(rowidAlias && { rowidAlias }),
            columns: visible.map((column) => ({
                name: column.name,
                type: column.type,
                ...(detailed && {
                    generated: column.hidden > 1, hasDefault: column.dflt_value != null,
                    indexed: !!column.pk || indexed.has(column.name),
                    unique: (!!column.pk && primaryKey.length === 1) || unique.has(column.name),
                }),
                nullable: !(column.notnull || (column.pk && rowidKey)), primaryKeyPosition: (completePrimaryKey && column.pk) || null,
            })),
            relations: [],
        })
        if (columnCount > MAX_COLUMNS) break
    }
    if (detailed) readForeignKeys(db, schema)
    return schema
}

function readForeignKeys(db: Database.Database, schema: SchemaRead) {
    if (schema.warnings.some((warning) => warning.code.endsWith("_truncated"))) {
        addWarning(schema.warnings, "keys_unavailable", "结构不完整，未展示数据库关系。")
        return
    }
    let keyCount = 0
    const byName = new Map(schema.tables.map((table) => [identifierKey(table.name), {
        table, columns: new Map(table.columns.map(({ name }) => [identifierKey(name), name])),
    }]))
    for (const { table, columns } of byName.values()) {
        const rows = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table.name)})`).all() as SqliteForeignKey[]
        keyCount += rows.length
        if (keyCount > MAX_KEYS) {
            schema.tables.forEach((item) => {
                item.relations = []
            })
            addWarning(schema.warnings, "keys_truncated", `关系字段超过 ${MAX_KEYS} 项，未展示数据库关系。`)
            break
        }
        const groups = new Map<number, SqliteForeignKey[]>()
        for (const row of rows) {
            const group = groups.get(row.id) ?? []
            group.push(row)
            groups.set(row.id, group)
        }
        for (const group of groups.values()) {
            group.sort((a, b) => a.seq - b.seq)
            const target = byName.get(identifierKey(group[0]!.table))
            const primaryKey = target?.table.columns
                .filter((column) => column.primaryKeyPosition)
                .sort((a, b) => a.primaryKeyPosition! - b.primaryKeyPosition!)
            const relation: DatasourceRelation = {
                name: null,
                fromTable: table.name,
                toSchema: null,
                toTable: target?.table.name ?? group[0]!.table,
                sameDatasource: true,
                mappings: group.map((row) => ({
                    from: columns.get(identifierKey(row.from)) ?? row.from,
                    to: row.to !== null
                        ? target?.columns.get(identifierKey(row.to)) ?? row.to
                        : primaryKey?.length === group.length ? primaryKey[row.seq]?.name ?? null : null,
                })),
                source: "database",
            }
            if (relation.mappings.some((mapping) => mapping.to === null)) {
                addWarning(schema.warnings, "relations_incomplete", "部分数据库关系的目标字段无法读取，这些关系不会提供给 AI。")
            }
            table.relations?.push(relation)
        }
    }
}

try {
    const db = new Database(job.path, { readonly: true, fileMustExist: true, timeout: 5000 })
    let result: SchemaRead | ReturnType<typeof readResultRows> | PreparedRead
    try {
        if (job.operation === "schema") result = readSchema(db, job.detailed)
        else if (job.operation === "prepare") {
            registerSqliteCalendar(db)
            const statement = db.prepare(job.sql)
            if (!statement.readonly || !statement.reader) throw new ServiceError("invalid_input", "查询必须返回只读结果。", "sql_invalid")
            try { statement.bind(...job.parameters) }
            catch { throw new ServiceError("invalid_input", "请核对占位符数量和参数类型。", "sql_invalid") }
            result = {
                columns: statement.columns().map(({ name, type }) => ({ name, type: type ?? undefined })),
                parameterCount: job.parameters.length,
            }
        } else {
            registerSqliteCalendar(db)
            const rows = db.prepare(job.sql).safeIntegers().iterate(...job.parameters) as Iterable<Record<string, unknown>>
            result = readResultRows(rows, job.resultBudget)
        }
    } finally {
        db.close()
    }
    finishJob({ result })
} catch (error) {
    const safe = job.operation === "prepare" ? preflightError(error) : error
    finishJob({ error: true, reason: safe instanceof ServiceError ? safe.reason : undefined,
        diagnostic: safe instanceof ServiceError && safe.reason === "sql_invalid" ? safe.message : undefined })
}
