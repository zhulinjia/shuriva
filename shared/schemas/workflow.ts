import { z } from "zod"
import { refundConfirmationLabel } from "../action-operations.js"
import { uuidSchema } from "./identifiers.js"
import { tableQueryParamsSchema, type TableQueryParams } from "./table-query.js"
import { workspaceRuntimeParamsSchema } from "./workspace.js"

const token = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().min(1).max(255)
const preview = {
    sourceId: uuidSchema, sourceName: name, table: name,
    confirmation: token, expiresAt: z.int().positive(),
}
const pageSizeOnly = z.strictObject({ pageSize: tableQueryParamsSchema.shape.pageSize.unwrap() })

export function workflowPageSupported(table: TableQueryParams | undefined): table is z.infer<typeof pageSizeOnly> | undefined {
    if (table === undefined) return true
    // Cleared table options may still be present as undefined before JSON serialization.
    return !!table && pageSizeOnly.safeParse(Object.fromEntries(Object.entries(table).filter(([, value]) => value !== undefined))).success
}

export const workflowPageParamsSchema = workspaceRuntimeParamsSchema.pick({ controls: true, offset: true, orderBy: true })
    .extend({ table: pageSizeOnly.optional() })
const pageRequest = z.strictObject({
    revision: z.int().positive(), params: workflowPageParamsSchema.optional(),
    idempotencyKey: uuidSchema,
})
const selection = z.strictObject({
    snapshot: token,
    indices: z.array(z.int().min(0).max(199)).min(1).max(200)
        .refine((items) => items.every((value, index) => index === 0 || value > items[index - 1]!)),
})
const columns = z.array(name).min(1).max(100).refine((items) => new Set(items).size === items.length)
export const exportRequestSchema = pageRequest.extend({ columns: columns.optional(), selection: selection.optional() })
// The chooser is a read-only fallback for the first preview. It cannot be submitted to execute.
export const exportPrepareSchema = exportRequestSchema.extend({ offerColumns: z.literal(true).optional() })
    .refine(({ offerColumns, columns }) => !(offerColumns && columns))
export const exportConfirmSchema = exportRequestSchema.extend({ confirmation: token })
export const exportPreviewSchema = z.strictObject({
    ...preview, columns, rowCount: z.int().min(1).max(200), byteCount: z.int().positive().max(1048576),
})
export const exportOptionsSchema = exportPreviewSchema.omit({ confirmation: true, expiresAt: true, byteCount: true })
    .extend({ reason: z.literal("export_limit") })
export const exportPreparationSchema = z.union([exportPreviewSchema, exportOptionsSchema])
export const downloadSchema = z.strictObject({ token })
export const exportTicketSchema = downloadSchema.extend({ expiresAt: z.int().positive() })
export const refundRequestSchema = pageRequest.extend({ key: z.int().positive() })
export const refundConfirmSchema = refundRequestSchema.extend({ confirmation: token })
export const refundPreviewSchema = z.strictObject({
    ...preview, keyField: name, key: z.int().positive(), actionName: z.literal(refundConfirmationLabel), executionId: uuidSchema,
})
export const refundStatusSchema = z.strictObject({
    executionId: uuidSchema,
    state: z.enum(["prepared", "dispatching", "unknown", "accepted", "rejected", "not_sent", "expired"]),
})
export type ExportRequest = z.infer<typeof exportRequestSchema>
export type ExportConfirm = z.infer<typeof exportConfirmSchema>
export type ExportPreview = z.infer<typeof exportPreviewSchema>
export type ExportPreparation = z.infer<typeof exportPreparationSchema>
export type ExportTicket = z.infer<typeof exportTicketSchema>
export type RefundRequest = z.infer<typeof refundRequestSchema>
export type RefundConfirm = z.infer<typeof refundConfirmSchema>
export type RefundPreview = z.infer<typeof refundPreviewSchema>
export type RefundStatus = z.infer<typeof refundStatusSchema>
