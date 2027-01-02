import Database from "better-sqlite3"
import type { FileRelationMapping, FileRelationStats } from "../../../shared/schemas/file-import.js"
import { ServiceError } from "../../errors.js"
import { quoteIdentifier } from "../query.js"

type SnapshotSchema = "main" | "snapshot"
const quoted = (value: string) => quoteIdentifier(value, "sqlite")

function tableColumns(db: Database.Database, schema: SnapshotSchema, table: string) {
    const entry = db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type='table' AND name=? AND name NOT GLOB 'sqlite_*'`).get(table)
    if (!entry) throw new ServiceError("invalid_input", "关联表不存在，请刷新后重新选择。")
    const columns = db.prepare("SELECT name, type FROM pragma_table_info(?, ?)").all(table, schema) as { name: string; type: string }[]
    return new Map(columns.map(({ name, type }) => [name, type]))
}

function validateKeys(db: Database.Database, relation: FileRelationMapping, schema: SnapshotSchema) {
    const from = tableColumns(db, schema, relation.fromTable)
    const to = tableColumns(db, schema, relation.toTable)
    if (new Set(relation.mappings.map((m) => m.from)).size !== relation.mappings.length ||
        new Set(relation.mappings.map((m) => m.to)).size !== relation.mappings.length) {
        throw new ServiceError("invalid_input", "每个关联字段只能出现一次。")
    }
    for (const mapping of relation.mappings) {
        const left = from.get(mapping.from)
        const right = to.get(mapping.to)
        if (left === undefined || right === undefined) throw new ServiceError("invalid_input", "关联字段不存在，请核对导入表头。")
        if (!left || !right) throw new ServiceError("invalid_input", "关联字段尚无可确定类型的值，请填入编号后重试。")
        if (left !== right && ![left, right].every(type => type === "INTEGER" || type === "REAL")) {
            throw new ServiceError("invalid_input", "关联字段类型不一致，请统一两端编号的格式后重试。")
        }
    }
}

function blankKey(field: string) {
    return `(${field} IS NULL OR trim(${field}, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) = '')`
}

function targetStats(db: Database.Database, relation: FileRelationMapping, schema: SnapshotSchema) {
    const keys = relation.mappings.map(({ to }) => quoted(to))
    const target = `${schema}.${quoted(relation.toTable)}`
    const blank = keys.map(blankKey).join(" OR ")
    return db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN missing THEN n ELSE 0 END), 0) AS emptyTargetKeys,
        COUNT(CASE WHEN NOT missing AND n > 1 THEN 1 END) AS duplicateKeys
        FROM (SELECT (${blank}) AS missing, COUNT(*) AS n FROM ${target} GROUP BY ${keys.join(", ")})`).get() as {
        emptyTargetKeys: number; duplicateKeys: number
    }
}

export function assertFileRelations(db: Database.Database, relations: readonly FileRelationMapping[], schema: SnapshotSchema = "main"): void {
    const checkedTargets = new Set<string>()
    for (const relation of relations) {
        validateKeys(db, relation, schema)
        const signature = JSON.stringify([relation.toTable, ...relation.mappings.map(({ to }) => to).sort()])
        if (checkedTargets.has(signature)) continue
        const { duplicateKeys, emptyTargetKeys } = targetStats(db, relation, schema)
        if (duplicateKeys || emptyTargetKeys) {
            throw new ServiceError("invalid_input", `「${relation.toTable}」的关联键有 ${duplicateKeys} 组重复值、${emptyTargetKeys} 行空值。请修正后重试。`)
        }
        checkedTargets.add(signature)
    }
}

export function previewFileRelation(db: Database.Database, relation: FileRelationMapping): FileRelationStats {
    validateKeys(db, relation, "main")
    const { emptyTargetKeys, duplicateKeys } = targetStats(db, relation, "main")
    const targetKeys = relation.mappings.map(({ to }) => quoted(to))
    const keyColumns = targetKeys.join(", ")
    const target = quoted(relation.toTable)
    const nonempty = `NOT (${targetKeys.map(blankKey).join(" OR ")})`
    const duplicateExamples = duplicateKeys
        ? db.prepare(`SELECT ${keyColumns} FROM ${target} WHERE ${nonempty} GROUP BY ${keyColumns} HAVING count(*) > 1 LIMIT 3`)
              .raw().all() as (string | number)[][]
        : []
    const match = relation.mappings.map(({ from, to }) => `s.${quoted(from)} = t.${quoted(to)}`).join(" AND ")
    const empty = relation.mappings.map(({ from }) => blankKey(`s.${quoted(from)}`)).join(" OR ")
    // Deduplicate lookup keys before counting, including when the candidate relationship is invalid.
    const counts = db.prepare(`SELECT COUNT(*) AS sourceRows, COUNT(t.${targetKeys[0]}) AS matchedRows,
        COUNT(CASE WHEN ${empty} THEN 1 END) AS emptyRows
        FROM ${quoted(relation.fromTable)} AS s
        LEFT JOIN (SELECT DISTINCT ${keyColumns} FROM ${target} WHERE ${nonempty}) AS t ON ${match}`).get() as {
        sourceRows: number; matchedRows: number; emptyRows: number
    }
    return { ...counts, unmatchedRows: counts.sourceRows - counts.matchedRows - counts.emptyRows, duplicateKeys, emptyTargetKeys,
        duplicateExamples: duplicateExamples.map((row) => row.map((value) => typeof value === "string" ? value.slice(0, 120) : value)) }
}
