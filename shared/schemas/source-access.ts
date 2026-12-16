import { z } from "zod"
import { identifier } from "./table-query.js"

const flag = z.boolean().optional()
const unique = (items: { name: string }[]) => new Set(items.map(item => item.name)).size === items.length

export const fieldDefaultSchema = z.enum(["standard", "hidden", "aggregate", "partial", "full", "blocked"])
export type FieldDefault = z.infer<typeof fieldDefaultSchema>

export const fieldAccessSchema = z.strictObject({
    name: identifier, visible: flag, ai: flag, read: flag, defaultVisible: flag, filter: flag, sort: flag,
    aggregate: flag, mask: z.enum(["partial", "full"]).optional(), export: flag, script: flag, write: flag,
})
export const rowScopeSchema = z.strictObject({
    field: identifier, value: z.union([z.string().min(1).max(1000).refine(v => !v.includes("\0")), z.int()]),
})
export const tableAccessSchema = z.strictObject({
    name: identifier, visible: flag, ai: flag, read: flag, profile: flag, export: flag,
    insert: flag, update: flag, delete: flag, row: rowScopeSchema.optional(),
    fieldDefault: fieldDefaultSchema.optional(),
    columns: z.array(fieldAccessSchema).max(2000).refine(unique).optional(),
})
export const tableDefaultSchema = z.enum(["query", "request", "blocked"])
export type TableDefault = z.infer<typeof tableDefaultSchema>

export const sourceAccessSchema = z.strictObject({
    tableDefault: tableDefaultSchema.optional(), exportDefault: flag,
    fieldDefault: fieldDefaultSchema.optional(),
    tables: z.array(tableAccessSchema).max(500).refine(unique),
})
export type FieldAccess = z.infer<typeof fieldAccessSchema>
export type TableAccess = z.infer<typeof tableAccessSchema>
export type SourceAccess = z.infer<typeof sourceAccessSchema>
export type RowScope = z.infer<typeof rowScopeSchema>

export function canRead(table?: TableAccess, field?: FieldAccess) {
    return table?.visible !== false && table?.read !== false && field?.visible !== false && field?.read !== false
}

export function canAggregate(table?: TableAccess, field?: FieldAccess) {
    return field?.visible !== false && canRead(table) && !field?.mask &&
        (field?.read === false ? field.aggregate === true : field?.aggregate !== false)
}

export function hasAccessPolicy(access?: SourceAccess): access is SourceAccess {
    return !!access && (!!access.tables.length || !!access.fieldDefault || !!access.tableDefault || access.exportDefault === false)
}

// Carry the source default through every lookup, including tables added after the policy was saved.
export function tablePolicy(access: SourceAccess | undefined, name: string) {
    const rule = access?.tables.find(table => table.name === name)
    if (!access?.tableDefault && !access?.fieldDefault && access?.exportDefault !== false) return rule
    // A default may restrict views, but can never explicitly authorize them.
    const denyRequests = access.tableDefault === "query" || access.tableDefault === "blocked"
    return {
        ...rule, name,
        ...(access.fieldDefault && !rule?.fieldDefault && { fieldDefault: access.fieldDefault }),
        ...(access.tableDefault === "blocked" && rule?.read !== true && { read: false }),
        ...(access.exportDefault === false && { export: false }),
        ...(denyRequests && {
            insert: rule?.insert === true, update: rule?.update === true, delete: rule?.delete === true,
        }),
    }
}

export function presetFields(mode: FieldDefault): Omit<FieldAccess, "name"> {
    switch (mode) {
        case "blocked": return { visible: false }
        case "aggregate": return { read: false, aggregate: true, script: false }
        case "partial":
        case "full": return { mask: mode }
        case "hidden": return { defaultVisible: false }
        case "standard": return {}
    }
}

// AI scope and an independent write veto do not detach a field from its default.
export function overridesDefault(field?: FieldAccess) {
    return !!field && Object.entries(field).some(([key, value]) =>
        value !== undefined && key !== "name" && key !== "ai" && !(key === "write" && value === false))
}

export function resolveField(mode: FieldDefault | undefined, name: string, field?: FieldAccess): FieldAccess | undefined {
    if (!mode || mode === "standard" || overridesDefault(field)) return field
    return { name, ...field, ...presetFields(mode) }
}

export function fieldPolicy(table: TableAccess | undefined, name: string) {
    return resolveField(table?.fieldDefault, name, table?.columns?.find(column => column.name === name))
}
