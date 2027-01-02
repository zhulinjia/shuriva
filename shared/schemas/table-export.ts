import { z } from "zod"
import { identifier, WORKSPACE_QUERY_FIELD_LIMIT, WORKSPACE_QUERY_ROW_LIMIT } from "./table-query.js"
import { queryWorkspaceSchema } from "./workspace-requests.js"
import { apiValuesSchema } from "./api-source.js"
import { uuidSchema } from "./identifiers.js"

export const TABLE_EXPORT_LIMIT = 5000
const fields = z.array(identifier).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT).refine(values => new Set(values).size === values.length)
const token = z.string().regex(/^\d{13}\.[A-Za-z0-9_-]{43}$/)

export const tableExportOptionsSchema = z.strictObject({
    fields, token, limit: z.literal(TABLE_EXPORT_LIMIT), snapshotComplete: z.boolean().optional(),
})
export const tableExportQuerySchema = queryWorkspaceSchema.extend({
    api: z.strictObject({ snapshotId: uuidSchema, inputs: apiValuesSchema }).optional(),
})
export type TableExportQuery = z.output<typeof tableExportQuerySchema>
export const tableExportRequestSchema = tableExportQuerySchema.extend({
    fields, token,
    format: z.enum(["csv", "xlsx"]),
    scope: z.enum(["page", "selected", "all"]),
    selected: z.array(z.strictObject({
        index: z.int().nonnegative().lt(WORKSPACE_QUERY_ROW_LIMIT),
        values: z.array(z.json()).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT),
    })).min(1).max(WORKSPACE_QUERY_ROW_LIMIT).optional(),
}).refine(({ scope, selected, fields }) => scope === "selected"
    ? !!selected && new Set(selected.map(row => row.index)).size === selected.length && selected.every(row => row.values.length === fields.length)
    : !selected)

export type TableExportOptions = z.output<typeof tableExportOptionsSchema>
export type TableExportRequest = z.output<typeof tableExportRequestSchema>
