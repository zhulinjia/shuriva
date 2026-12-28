import type { DatasourcePreferences, DatasourceRelation, DatasourceTable, MetadataWarning, SchemaRead } from "../../shared/schemas/datasource-metadata.js"
import { DATASOURCE_COLUMN_LIMIT } from "../../shared/schemas/source-access.js"

export const MAX_TABLES = 500
export const MAX_COLUMNS = DATASOURCE_COLUMN_LIMIT
export const MAX_KEYS = 10_000
const MAX_COMMENT_LENGTH = 1500

type Flag = number | boolean | string
const flag = (value: Flag) => value === true || value === 1 || value === "1"

// Only complete, bounded catalog definitions can supply a picker. Never
// sample records or guess how a vendor-specific escape should be decoded.
function enumLabels(raw: ColumnRow["enum_labels"]) {
    if (!raw) return
    let values: string[]
    if (typeof raw === "string") {
        if (raw.length > 4096 || !/^enum\('(?:[^'\\]|'')*'(?:,'(?:[^'\\]|'')*')*\)$/i.test(raw)) return
        values = Array.from(raw.matchAll(/'((?:[^']|'')*)'/g), m => m[1]!.replaceAll("''", "'"))
    } else values = raw
    if (values.length && values.length <= 64 && values.every(v => v.length && v.length <= 128 && v.trim() === v)
        && new Set(values).size === values.length) return values
}

export type ColumnRow = {
    is_unsigned?: Flag
    numeric_precision?: string | number | null
    numeric_scale?: string | number | null
    max_length?: string | number | null
    enum_labels?: string[] | string | null
    has_default?: Flag
    is_generated?: Flag
    partitioned?: Flag
    is_indexed?: Flag
    is_unique?: Flag
    table_name: string
    column_name: string
    data_type: string
    is_nullable?: string | null
    table_type?: string | null
    table_comment?: string | null
    column_comment?: string | null
}
export type KeyRow = {
    table_name: string
    column_name: string | null
    constraint_name: string
    constraint_type: "PRIMARY KEY" | "FOREIGN KEY"
    ordinal_position: number | string
    referenced_table_schema: string | null
    referenced_table_name: string | null
    referenced_column_name: string | null
}

export function addWarning(warnings: MetadataWarning[], code: string, message: string): void {
    if (!warnings.some((warning) => warning.code === code)) warnings.push({ code, message })
}

export function groupColumns(rows: readonly ColumnRow[]): SchemaRead {
    const warnings: MetadataWarning[] = []
    if (rows.length > MAX_COLUMNS) addWarning(warnings, "columns_truncated", `字段超过 ${MAX_COLUMNS} 个，只显示部分结构。`)
    const tables = new Map<string, DatasourceTable>()
    const safeComment = (value: string | null | undefined) => {
        if (!value || value.length <= MAX_COMMENT_LENGTH) return { comment: value || null }
        addWarning(warnings, "comments_omitted", "部分数据库注释过长，未读取这些注释。")
        return { comment: null, commentOmitted: true as const }
    }
    for (const row of rows.slice(0, MAX_COLUMNS)) {
        let table = tables.get(row.table_name)
        if (!table) {
            if (tables.size >= MAX_TABLES) {
                addWarning(warnings, "tables_truncated", `表和视图超过 ${MAX_TABLES} 个，只显示部分结构。`)
                break
            }
            const type = row.table_type?.toUpperCase()
            const kind = type?.includes("VIEW") ? "view" : type === "BASE TABLE" ? "table" : "unknown"
            table = { name: row.table_name, kind, ...safeComment(row.table_comment), columns: [], relations: [] }
            if (row.partitioned != null && flag(row.partitioned)) table.partitioned = true
            tables.set(row.table_name, table)
        }
        const options = enumLabels(row.enum_labels)
        table.columns.push({
            name: row.column_name,
            type: row.data_type,
            ...(row.is_unsigned != null && flag(row.is_unsigned) && { unsigned: true as const }),
            ...(row.numeric_precision != null && { precision: Number(row.numeric_precision) }),
            ...(row.numeric_scale != null && { scale: Number(row.numeric_scale) }),
            ...(Number(row.max_length) > 0 && { maxLength: Number(row.max_length) }),
            ...(options && { enumValues: options }),
            ...(row.is_nullable == null ? {} : { nullable: row.is_nullable === "YES" }),
            ...(row.has_default != null && { hasDefault: flag(row.has_default) }),
            ...(row.is_generated != null && { generated: flag(row.is_generated) }),
            ...(row.is_indexed != null && { indexed: flag(row.is_indexed) }),
            ...(row.is_unique != null && { unique: flag(row.is_unique) }),
            ...safeComment(row.column_comment),
        })
    }
    return { tables: [...tables.values()], warnings }
}

/** Keep composite keys together; never report a partially truncated key as complete. */
export function applyKeys(schema: SchemaRead, rows: readonly KeyRow[], currentSchema: string): void {
    if (schema.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated")) {
        addWarning(schema.warnings, "keys_unavailable", "结构不完整，未展示主键及关系。")
        return
    }
    if (rows.length > MAX_KEYS) {
        addWarning(schema.warnings, "keys_truncated", `主键和关联信息超过 ${MAX_KEYS} 项，未展示键及关系。`)
        return
    }
    const tables = new Map(schema.tables.map((table) => [table.name, table]))
    const groups = new Map<string, KeyRow[]>()
    for (const row of rows) {
        const key = JSON.stringify([row.table_name, row.constraint_name, row.constraint_type])
        const group = groups.get(key) ?? []
        group.push(row)
        groups.set(key, group)
    }
    for (const group of groups.values()) {
        const first = group[0]!
        const table = tables.get(first.table_name)
        const positions = group.map((row) => Number(row.ordinal_position))
        if (first.constraint_type === "PRIMARY KEY") {
            if (!table || group.some((row) => !table.columns.some((column) => column.name === row.column_name))) {
                addWarning(schema.warnings, "keys_incomplete", "部分主键字段不可见，未展示这些主键。")
                continue
            }
            for (const row of group) {
                const column = table.columns.find((item) => item.name === row.column_name)!
                column.primaryKeyPosition = Number(row.ordinal_position)
            }
            continue
        }
        if (first.referenced_table_schema && first.referenced_table_schema !== currentSchema) {
            addWarning(schema.warnings, "relations_outside_scope", "部分数据库关系的目标不在当前数据源范围内，未展示这些关系。")
            continue
        }
        const target = tables.get(first.referenced_table_name ?? "")
        if (
            !table ||
            !target ||
            !first.referenced_table_name ||
            new Set(positions).size !== positions.length ||
            group.some(
                (row) =>
                    !row.referenced_table_name ||
                    !row.referenced_column_name ||
                    row.referenced_table_name !== first.referenced_table_name ||
                    row.referenced_table_schema !== first.referenced_table_schema ||
                    !table.columns.some((column) => column.name === row.column_name) ||
                    !target.columns.some((column) => column.name === row.referenced_column_name),
            )
        ) {
            addWarning(schema.warnings, "relations_incomplete", "部分数据库关系无法完整读取，未展示这些关系。")
            continue
        }
        const relation: DatasourceRelation = {
            name: first.constraint_name,
            fromTable: first.table_name,
            toSchema: first.referenced_table_schema,
            toTable: first.referenced_table_name,
            sameDatasource: first.referenced_table_schema === currentSchema,
            mappings: group
                .sort((a, b) => Number(a.ordinal_position) - Number(b.ordinal_position))
                .map((row) => ({ from: row.column_name!, to: row.referenced_column_name })),
            source: "database",
        }
        table.relations?.push(relation)
    }
}

export function relationExists(relation: DatasourcePreferences["relations"][number], tables: readonly DatasourceTable[]): boolean {
    const from = tables.find((table) => table.name === relation.fromTable)
    const to = tables.find((table) => table.name === relation.toTable)
    return Boolean(
        from &&
        to &&
        relation.mappings.every(
            (mapping) =>
                from.columns.some((column) => column.name === mapping.from) && to.columns.some((column) => column.name === mapping.to),
        ),
    )
}
