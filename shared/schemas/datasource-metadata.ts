import { uuidSchema } from "./identifiers.js"
import { apiCapabilitySchema } from "./api-source.js"
import { apiActionDefinitionSchema } from "./api-action.js"
import { z } from "zod"
import { suggestedRelationSchema } from "./source-insights.js"
import { dictionarySummarySchema } from "./source-dictionary.js"
import { DATASOURCE_COLUMN_LIMIT, sourceAccessSchema } from "./source-access.js"

// Updates carry the complete access list for up to 10,000 discovered columns, plus notes.
export const METADATA_REQUEST_BODY_BYTES = 16 * 1024 * 1024

const fingerprint = z.string().regex(/^[0-9a-f]{64}$/)
const identifier = z.string().min(1).max(255)
const description = z.string().trim().max(1500)
const analysisText = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
export const fieldAnalysisSchema = z.strictObject({
    sensitivity: z.enum(["normal", "sensitive", "uncertain"]),
    businessRole: analysisText,
    dictionary: z.boolean().optional(),
    reason: analysisText,
})
export type FieldAnalysis = z.infer<typeof fieldAnalysisSchema>
const noteSchema = z.strictObject({ name: identifier, description, origin: z.enum(["ai", "user"]).optional() })
const columnNoteSchema = noteSchema.extend({ analysis: fieldAnalysisSchema.optional() })
const tableNoteSchema = noteSchema.extend({ columns: z.array(columnNoteSchema).max(DATASOURCE_COLUMN_LIMIT) })
export const relationMappingSchema = z.strictObject({
    fromTable: identifier,
    toTable: identifier,
    mappings: z.array(z.strictObject({ from: identifier, to: identifier })).min(1).max(20),
})
const relationSchema = relationMappingSchema.extend({ id: uuidSchema, description })

export const datasourcePreferencesSchema = z
    .object({
        revision: z.number().int().min(0),
        access: sourceAccessSchema,
        tables: z.array(tableNoteSchema).max(500),
        relations: z.array(relationSchema).max(500),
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
        value.tables.forEach((table, index) =>
            checkUnique(
                table.columns.map((column) => column.name),
                ["tables", index, "columns"],
            ),
        )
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
export const metadataUpdateSchema = datasourcePreferencesSchema.safeExtend({
    expectedFileRevision: z.int().positive().optional(),
})
const discoveredRelationSchema = z.object({
    name: z.string().nullable(), fromTable: z.string(), toSchema: z.string().nullable(), toTable: z.string(), sameDatasource: z.boolean(),
    mappings: z.array(z.object({ from: z.string(), to: z.string().nullable() })), source: z.literal("database"),
})
const datasourceColumnSchema = z.strictObject({
    unverifiedDescription: z.literal(true).optional(),
    unsigned: z.literal(true).optional(),
    precision: z.number().int().optional(), scale: z.number().int().optional(),
    maxLength: z.number().int().positive().optional(),
    enumValues: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
    indexed: z.boolean().optional(), unique: z.boolean().optional(), generated: z.boolean().optional(), hasDefault: z.boolean().optional(),
    name: z.string(), type: z.string(), nullable: z.boolean().nullish(), primaryKeyPosition: z.number().nullish(),
    comment: z.string().nullish(), commentOmitted: z.literal(true).optional(), description: z.string().optional(),
})
const datasourceTableSchema = z.strictObject({
        api: apiCapabilitySchema.optional(), apiAiFields: z.array(identifier).optional(),
        fingerprint: fingerprint.optional(), partitioned: z.boolean().optional(),
        name: z.string(), kind: z.enum(["table", "view", "unknown"]).optional(), rowidAlias: z.enum(["_rowid_", "rowid", "oid"]).optional(),
        comment: z.string().nullish(), commentOmitted: z.literal(true).optional(), description: z.string().optional(), columns: z.array(datasourceColumnSchema), relations: z.array(discoveredRelationSchema).optional(),
})
const metadataWarning = z.object({ code: z.string(), message: z.string() })
export const catalogAcceptanceSchema = z.strictObject({ version: fingerprint })
export const catalogDiffSchema = z.object({
    version: fingerprint, baseline: fingerprint.optional(), complete: z.boolean(),
    added: z.array(z.string()), removed: z.array(z.string()), changed: z.array(z.string()),
})
export const datasourceSchemaResponse = z.strictObject({
    dictionaries: z.array(dictionarySummarySchema).max(DATASOURCE_COLUMN_LIMIT).optional(),
    apiActions: z.array(apiActionDefinitionSchema).max(100).optional(),
    catalog: catalogDiffSchema.optional(),
    suggestions: z.array(suggestedRelationSchema).max(100).optional(),
    tables: z.array(datasourceTableSchema), warnings: z.array(metadataWarning),
    preferences: datasourcePreferencesSchema, fileRevision: z.number().int().positive().optional(),
})
export type DatasourceRelation = z.infer<typeof discoveredRelationSchema>
export type DatasourceColumn = z.infer<typeof datasourceColumnSchema>
export type DatasourceTable = z.infer<typeof datasourceTableSchema>
export type MetadataWarning = z.infer<typeof metadataWarning>
export type DatasourceSchema = z.infer<typeof datasourceSchemaResponse>
export type SchemaRead = { tables: DatasourceTable[]; warnings: MetadataWarning[] }
