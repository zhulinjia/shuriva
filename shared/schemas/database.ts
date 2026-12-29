import { SQL_TEXT_LIMIT, sqlParameterSchema, outputAnnotationsSchema, workspaceRowKeySchema } from "./workspace-query.js"
import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { identifier } from "./table-query.js"
import { publicRule } from "./protocol-fields.js"

const scalar = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()])
export const databaseOperation = z.enum(["insert", "update", "delete"])
export const sqlInputSchema = z.strictObject({
    datasourceId: uuidSchema,
    sql: z.string().trim().min(1).max(SQL_TEXT_LIMIT),
    workspace: z.strictObject({ id: uuidSchema, revision: z.number().int().positive() }).optional(),
})
export const inspectSqlSchema = sqlInputSchema.extend({ parameters: sqlParameterSchema.optional() })
export type SqlInput = z.infer<typeof inspectSqlSchema>

export const recordFormSchema = z.strictObject({
    standalone: z.enum(["form", "button"]).optional(),
    keyField: identifier,
    operations: z.array(databaseOperation).min(1).max(3),
    updateEntry: z.enum(["toolbar", "row", "both"]).optional()
        .describe("含 update 时必须明确入口。row 仅逐条修改，toolbar 工具栏可批量修改，both 同时显示两种入口。"),
    fields: z.array(z.strictObject({
        field: identifier, label: z.string().trim().min(1).max(120).optional(),
        input: z.enum(["text", "number", "date", "boolean", "textarea"]).optional(),
        required: z.boolean().optional(),
    })).max(100),
}).refine(form => form.operations.includes("update") === (form.updateEntry !== undefined), {
    path: ["updateEntry"], ...publicRule("仅在允许修改记录时指定编辑入口，需明确选择逐条、工具栏或两者。"),
})
export type RecordForm = z.infer<typeof recordFormSchema>
export const formInputSchema = z.strictObject({
    datasourceId: uuidSchema,
    workspace: sqlInputSchema.shape.workspace.unwrap(),
    componentId: identifier, operation: databaseOperation,
    keys: z.array(workspaceRowKeySchema).max(100),
    values: z.record(identifier, scalar),
})
export type FormInput = z.infer<typeof formInputSchema>
export const databaseInputSchema = z.union([sqlInputSchema, formInputSchema])
export type DatabaseInput = z.infer<typeof databaseInputSchema>
export const savedStatementSchema = sqlInputSchema.omit({ workspace: true }).extend({
    id: uuidSchema, title: z.string().trim().min(1).max(80),
})
export type SavedStatement = z.infer<typeof savedStatementSchema>
export const databaseTableSchema = z.strictObject({ datasourceId: uuidSchema, table: identifier })
export const writeGrantSchema = z.strictObject({
    operations: z.array(databaseOperation).max(3),
    columns: z.array(identifier).max(100),
    maxRows: z.number().int().min(1).max(100),
})
const grantSnapshot = z.string().regex(/^[a-f0-9]{64}$/)
export const grantInputSchema = databaseTableSchema.extend({
    grant: writeGrantSchema.nullable(), revision: uuidSchema.nullable(), confirmed: z.literal(true),
    metadataRevision: z.number().int().nonnegative().optional(), snapshot: grantSnapshot.optional(),
}).refine(input => !input.grant || !!input.snapshot, { path: ["snapshot"], message: "请先核对当前表权限。" })
const grantView = {
    snapshot: grantSnapshot.optional(),
    editor: z.strictObject({
        metadataRevision: z.number().int().nonnegative(),
        columns: z.array(z.strictObject({ name: z.string(), type: z.string() })),
    }).optional(),
}
export const grantResultSchema = z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("active"), grant: writeGrantSchema, revision: uuidSchema, ...grantView }),
    z.strictObject({ status: z.literal("none"), grant: z.null(), revision: uuidSchema.nullable(), ...grantView }),
    z.strictObject({ status: z.enum(["stale", "unavailable"]), grant: z.null(), revision: uuidSchema, ...grantView }),
])
export type GrantInput = z.infer<typeof grantInputSchema>
export type WriteGrant = z.infer<typeof writeGrantSchema>

export const statementResultSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("query"), table: identifier, identity: identifier.optional(), annotations: outputAnnotationsSchema.optional(),
        fields: z.array(z.strictObject({ name: identifier, type: z.string() })).max(100) }),
    z.strictObject({ kind: z.literal("mutation"), table: identifier, operation: databaseOperation }),
])
export const databaseReceiptSchema = z.strictObject({ executionId: uuidSchema, token: uuidSchema })
export const databaseApprovalSchema = databaseReceiptSchema.extend({ confirmed: z.literal(true), tableConfirmation: identifier.optional() })
export const databasePreviewSchema = databaseReceiptSchema.extend({
    datasourceId: uuidSchema, source: z.string(), table: identifier, operation: databaseOperation,
    count: z.number().int().positive().max(100), expiresAt: z.number().int(), highRisk: z.boolean(),
    priorInsertAt: z.number().int().optional(),
    changes: z.array(z.strictObject({ before: z.record(identifier, scalar).nullable(), after: z.record(identifier, scalar).nullable() })).max(100),
})
export const databaseStatusSchema = z.strictObject({
    executionId: uuidSchema,
    state: z.enum(["pending", "executing", "succeeded", "failed", "cancelled", "expired", "unknown", "reviewed_present", "reviewed_absent"]),
    count: z.number().int().min(0).max(100),
})
export type DatabasePreview = z.infer<typeof databasePreviewSchema>
export type DatabaseStatus = z.infer<typeof databaseStatusSchema>
export type DatabaseApproval = z.infer<typeof databaseApprovalSchema>

const insertReviewReceipt = z.strictObject({
    executionId: uuidSchema, reviewToken: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number().int(),
})
export const insertReviewSchema = insertReviewReceipt.extend({
    datasourceId: uuidSchema, source: z.string(), table: identifier, createdAt: z.number().int(),
    count: z.number().int().min(1).max(100),
})
export const insertReviewResultSchema = z.strictObject({ executionId: uuidSchema, outcome: z.enum(["present", "absent"]) })
export const reconcileInsertSchema = insertReviewReceipt.extend({
    input: databaseInputSchema, confirmed: z.literal(true), tableConfirmation: identifier,
    outcome: insertReviewResultSchema.shape.outcome,
})
export type InsertReview = z.infer<typeof insertReviewSchema>
export type ReconcileInsert = z.infer<typeof reconcileInsertSchema>
