import { transformReadSchema } from "./transform-access.js"
import { z } from "zod"
import { apiKeySchema, apiReadParamsSchema } from "./api-source.js"
import { uuidSchema } from "./identifiers.js"
import { workspaceDocumentSchema } from "./workspace.js"

const revision = z.int().positive()
const saved = { id: uuidSchema, revision }
const scope = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("saved"), ...saved }),
    z.strictObject({ kind: z.literal("draft"), document: workspaceDocumentSchema, baseline: z.strictObject(saved).optional() }),
    z.strictObject({ kind: z.literal("version"), ...saved, targetRevision: z.int().nonnegative() }),
])
export const apiComponentRequestSchema = z.strictObject({
    scope, componentId: z.string().min(1).max(255), params: apiReadParamsSchema, automatic: z.boolean(),
})
export type ApiComponentRequest = z.input<typeof apiComponentRequestSchema>
export type ParsedApiComponentRequest = z.output<typeof apiComponentRequestSchema>
export const apiPageResultSchema = z.strictObject({
    transformRead: transformReadSchema.optional(),
    rows: z.array(z.record(apiKeySchema, z.union([z.string().max(65536), z.number().finite(), z.boolean(), z.null()]))).max(200),
    total: z.int().nonnegative().optional(), more: z.boolean().optional(), cursor: z.string().max(100).optional(),
    partial: z.boolean(), truncated: z.boolean(),
})
export type ApiPageResult = z.infer<typeof apiPageResultSchema>
