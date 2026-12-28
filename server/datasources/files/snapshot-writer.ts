import Database from "better-sqlite3"
import { ServiceError } from "../../errors.js"
import { MAX_COLUMNS, MAX_TABLES } from "../metadata.js"
import { quoteIdentifier } from "../query.js"
import type { FileRelationMapping, FileSelection } from "../../../shared/schemas/file-import.js"
import type { ImportTable } from "./parser.js"
import { assertFileRelations } from "./relations.js"

const quote = (name: string) => quoteIdentifier(name, "file")

function applyTable(db: Database.Database, selection: FileSelection, data: ImportTable) {
    const name = selection.table
    const exists = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ? COLLATE NOCASE").get(name) as
        | { name: string } | undefined
    if (selection.mode === "add" && exists) throw new ServiceError("conflict", `表「${name}」已存在，请改名或选择替换。`)
    if (selection.mode === "replace" && exists?.name !== name) throw new ServiceError("conflict", `要替换的表「${name}」不存在，请重新选择。`)
    const types = [...data.types]
    if (selection.mode === "replace") {
        // Keep all existing fields compatible, including saved workspaces, filters, scopes and relation keys.
        const previous = db.prepare("SELECT name, type FROM pragma_table_info(?)").all(name) as { name: string; type: string }[]
        for (const column of previous) {
            const i = data.columns.indexOf(column.name)
            if (i < 0) throw new ServiceError("conflict", `替换「${name}」会移除原字段「${column.name}」，已保留旧表。`)
            if (types[i] === column.type || column.type === "") continue
            const previouslyEmptyText = column.type === "TEXT" &&
                !db.prepare(`SELECT 1 FROM ${quote(name)} WHERE ${quote(column.name)} IS NOT NULL LIMIT 1`).get()
            if (previouslyEmptyText || (column.type === "REAL" && types[i] === "INTEGER") || data.rows.every((row) => row[i] === null))
                types[i] = column.type as ImportTable["types"][number]
            else throw new ServiceError("conflict", `「${name}」的字段「${column.name}」类型发生变化，已保留旧表。`)
        }
        db.exec(`DROP TABLE ${quote(name)}`)
    }
    const columns = data.columns.map((column, i) => quote(column) + " " + types[i])
    db.exec(`CREATE TABLE ${quote(name)} (${columns.join(", ")})`)
    const insert = db.prepare(`INSERT INTO ${quote(name)} VALUES (${columns.map(() => "?").join(", ")})`)
    for (const row of data.rows) insert.run(...row)
}

export function writeSnapshot(
    path: string,
    tables: ImportTable[],
    selections: FileSelection[],
    expectedRevision: number,
    relations: readonly FileRelationMapping[],
) {
    const db = new Database(path, { fileMustExist: true })
    try {
        return db.transaction(() => {
            if (db.pragma("user_version", { simple: true }) !== expectedRevision)
                throw new ServiceError("conflict", "文件数据源已更新，请读取最新结构后重试。", "file_revision_conflict")
            const names = new Set<string>()
            const initialTables: { name: string; columns: { name: string }[] }[] = []
            for (const selection of selections) {
                const lower = selection.table.toLowerCase()
                if (names.has(lower)) throw new ServiceError("invalid_input", "一批导入中的目标表名必须互不相同。")
                names.add(lower)
                const table = tables.find((table) => table.fileIndex === selection.fileIndex && table.sheet === selection.sheet)
                if (!table) throw new ServiceError("invalid_input", "文件中没有选中的表，请重新预览。")
                applyTable(db, selection, table)
                if (!expectedRevision) initialTables.push({ name: selection.table, columns: table.columns.map(name => ({ name })) })
            }
            const totals = db.prepare(`SELECT COUNT(DISTINCT tables.name) AS tables, COUNT(*) AS columns
                FROM sqlite_schema AS tables, pragma_table_info(tables.name) AS fields WHERE tables.type = 'table'`).get() as
                { tables: number; columns: number }
            if (totals.tables > MAX_TABLES || totals.columns > MAX_COLUMNS)
                throw new ServiceError("invalid_input", "数据源中的表或字段过多，请拆分为不同的数据源。")
            if (relations.length) assertFileRelations(db, relations)
            db.pragma(`user_version = ${expectedRevision + 1}`)
            return initialTables
        }).immediate()
    } finally {
        db.close()
    }
}
