import { uuidSchema } from "./identifiers.js"
import { z } from "zod"

const identifier = z.string().min(1).max(255)
const description = z.string().trim().max(1500)
const columnNoteSchema = z.object({ name: identifier, description }).strict()
const tableNoteSchema = z.object({ name: identifier, description, columns: z.array(columnNoteSchema).max(2000) }).strict()
export const relationMappingSchema = z.strictObject({
    fromTable: identifier,
    toTable: identifier,
    mappings: z.array(z.strictObject({ from: identifier, to: identifier })).min(1).max(20),
})
const relationSchema = relationMappingSchema.extend({ id: uuidSchema, description })
const scopeTableSchema = z.object({ name: identifier, columns: z.array(identifier).max(2000) }).strict()

export const datasourcePreferencesSchema = z
    .object({
        revision: z.number().int().min(0),
        tables: z.array(tableNoteSchema).max(500),
        relations: z.array(relationSchema).max(500),
        aiScope: z.object({ mode: z.enum(["all", "selected"]), tables: z.array(scopeTableSchema).max(500) }).strict(),
    })
    .strict()
    .superRefine((value, context) => {
        const checkUnique = (items: string[], path: (string | number)[]) => {
            if (new Set(items).size !== items.length) context.addIssue({ code: "custom", path, message: "存在重复项目。" })
        }
        checkUnique(
            value.tables.map((table) => table.name),
            ["tables"],
        )
        checkUnique(
            value.relations.map((relation) => relation.id),
            ["relations"],
        )
        checkUnique(
            value.aiScope.tables.map((table) => table.name),
            ["aiScope", "tables"],
        )
        value.tables.forEach((table, index) =>
            checkUnique(
                table.columns.map((column) => column.name),
                ["tables", index, "columns"],
            ),
        )
        value.aiScope.tables.forEach((table, index) => checkUnique(table.columns, ["aiScope", "tables", index, "columns"]))
        value.relations.forEach((relation, index) => {
            checkUnique(
                relation.mappings.map((mapping) => mapping.from),
                ["relations", index, "mappings"],
            )
            checkUnique(
                relation.mappings.map((mapping) => mapping.to),
                ["relations", index, "mappings"],
            )
        })
    })

export type DatasourcePreferences = z.infer<typeof datasourcePreferencesSchema>
const discoveredRelationSchema = z.object({
    name: z.string().nullable(), fromTable: z.string(), toSchema: z.string().nullable(), toTable: z.string(), sameDatasource: z.boolean(),
    mappings: z.array(z.object({ from: z.string(), to: z.string().nullable() })), source: z.literal("database"),
})
const datasourceColumnSchema = z.object({
    name: z.string(), type: z.string(), nullable: z.boolean().nullish(), primaryKeyPosition: z.number().nullish(),
    comment: z.string().nullish(), description: z.string().optional(),
})
const datasourceTableSchema = z.object({
        name: z.string(), kind: z.enum(["table", "view", "unknown"]).optional(), rowidAlias: z.enum(["_rowid_", "rowid", "oid"]).optional(),
        comment: z.string().nullish(), description: z.string().optional(), columns: z.array(datasourceColumnSchema), relations: z.array(discoveredRelationSchema).optional(),
})
const metadataWarning = z.object({ code: z.string(), message: z.string() })
export const datasourceSchemaResponse = z.object({
    tables: z.array(datasourceTableSchema), warnings: z.array(metadataWarning),
    preferences: datasourcePreferencesSchema, fileRevision: z.number().int().positive().optional(),
})
export type DatasourceRelation = z.infer<typeof discoveredRelationSchema>
export type DatasourceColumn = z.infer<typeof datasourceColumnSchema>
export type DatasourceTable = z.infer<typeof datasourceTableSchema>
export type MetadataWarning = z.infer<typeof metadataWarning>
export type DatasourceSchema = z.infer<typeof datasourceSchemaResponse>
export type SchemaRead = { tables: DatasourceTable[]; warnings: MetadataWarning[] }
