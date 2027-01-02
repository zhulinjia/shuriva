import { z } from "zod"
import { validFileIdentifier } from "../file-identifiers.js"
import { MAX_FILE_BYTES, MAX_IMPORT_FILES } from "../file-import-limits.js"
import type { relationMappingSchema } from "./datasource-metadata.js"
import { publicDatasourceSchema } from "./datasource.js"

const files = z.array(z.object({
    name: z.string().min(1).max(255),
    content: z.string().min(1).max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
}).strict()).min(1).max(MAX_IMPORT_FILES)
const tables = z.array(z.object({
    fileIndex: z.number().int().min(0).max(MAX_IMPORT_FILES - 1),
    sheet: z.string().min(1).max(255),
    table: z.string().trim().refine(validFileIdentifier).refine((name) => !/^(?:sqlite|pragma)_/i.test(name)),
    mode: z.enum(["add", "replace"]),
}).strict()).min(1).max(32).refine((items) =>
    new Set(items.map(({ fileIndex, sheet }) => JSON.stringify([fileIndex, sheet]))).size === items.length)
export const previewInput = z.object({ files }).strict()
export const createInput = z.object({ files, tables, name: z.string().trim().min(1).max(120) }).strict()
export const updateInput = z.object({ files, tables, revision: z.number().int().positive() }).strict()
export type FileUpload = z.infer<typeof files>[number]
export type FileSelection = z.infer<typeof tables>[number]
export type PreviewFileImportInput = z.infer<typeof previewInput>
export type CreateFileSourceInput = z.infer<typeof createInput>
export type UpdateFileSourceInput = z.infer<typeof updateInput>

const fileCellSchema = z.union([z.string(), z.number(), z.null()])
export type FileCell = z.infer<typeof fileCellSchema>
const tablePreviewSchema = z.object({
    fileIndex: z.number().int().nonnegative(),
    sheet: z.string(), table: z.string(), columns: z.array(z.string()),
    columnTypes: z.array(z.enum(["text", "integer", "number", "date", "datetime", "unknown"])).optional(),
    rows: z.array(z.array(fileCellSchema)), rowCount: z.number().int().nonnegative(),
})
export const fileImportPreviewSchema = z.object({ tables: z.array(tablePreviewSchema), warnings: z.array(z.string()) })
export const importedFileSourceSchema = publicDatasourceSchema.extend({ engine: z.literal("file"), fileRevision: z.number().int().positive() })

export type ImportTablePreview = z.infer<typeof tablePreviewSchema>
export type FileImportPreview = z.infer<typeof fileImportPreviewSchema>
export type ImportedFileSource = z.infer<typeof importedFileSourceSchema>

export type FileRelationMapping = z.infer<typeof relationMappingSchema>
const rowCount = z.number().int().nonnegative()
export const fileRelationStatsSchema = z.object({
    sourceRows: rowCount, matchedRows: rowCount, emptyRows: rowCount, unmatchedRows: rowCount, duplicateKeys: rowCount,
    duplicateExamples: z.array(z.array(z.union([z.string(), z.number()]))), emptyTargetKeys: rowCount,
})
export type FileRelationStats = z.infer<typeof fileRelationStatsSchema>
