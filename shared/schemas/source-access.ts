import { z } from "zod"
import { identifier } from "./table-query.js"

const unique = (items: { name: string }[]) => new Set(items.map(item => item.name)).size === items.length
export const DATASOURCE_COLUMN_LIMIT = 10_000

export const fieldAccessSchema = z.strictObject({
    name: identifier, allowAiValues: z.boolean(), permissionOrigin: z.enum(["auto", "user"]),
})
export const tableAccessSchema = z.strictObject({
    name: identifier,
    columns: z.array(fieldAccessSchema).max(DATASOURCE_COLUMN_LIMIT).refine(unique),
})
export const sourceAccessSchema = z.strictObject({
    version: z.literal(3),
    tables: z.array(tableAccessSchema).max(500).refine(unique)
        .refine(tables => tables.reduce((n, table) => n + table.columns.length, 0) <= DATASOURCE_COLUMN_LIMIT),
})
export type FieldAccess = z.infer<typeof fieldAccessSchema>
export type TableAccess = z.infer<typeof tableAccessSchema>
export type SourceAccess = z.infer<typeof sourceAccessSchema>

// Missing entries never authorize access, including newly discovered objects.
export function tablePolicy(access: SourceAccess | undefined, name: string) {
    return access?.version === 3 ? access.tables.find(table => table.name === name) : undefined
}

export function fieldPolicy(table: TableAccess | undefined, name: string) {
    return table?.columns.find(column => column.name === name)
}
