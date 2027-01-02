import { transformReadSchema } from "./transform-access.js"
import { z } from "zod"
import { apiReadParamsSchema } from "./api-source.js"
import { workspaceRuntimeParamsSchema } from "./workspace-query.js"
import { workspaceQueryResultSchema } from "./workspace-results.js"
import { calendarBoundsSchema } from "./time-range.js"
import { identifier } from "./table-query.js"
import { uuidSchema } from "./identifiers.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "./workspace.js"

// Keep all data bindings, private components and authorization-sensitive
// options. Pure presentation edits do not change a draft's snapshot.
export function apiDraftBinding(document: WorkspaceDocument) {
    return JSON.stringify({ ...document, layout: undefined, title: undefined, description: undefined,
        components: document.components.map(item => ({ ...item, title: undefined, layout: undefined }))
            .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) })
}

const revision = z.int().positive()
const saved = { id: uuidSchema, revision }
const scope = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("saved"), ...saved }),
    z.strictObject({ kind: z.literal("draft"), document: workspaceDocumentSchema, baseline: z.strictObject(saved).optional() }),
    z.strictObject({ kind: z.literal("version"), ...saved, targetRevision: z.int().nonnegative() }),
])
export const apiComponentRequestSchema = z.strictObject({
    scope, componentId: z.string().min(1).max(255), params: apiReadParamsSchema.pick({ inputs: true }), automatic: z.boolean(),
    runtime: workspaceRuntimeParamsSchema.optional(), refresh: z.boolean().optional(),
    snapshotId: uuidSchema.optional(),
    purpose: z.enum(["total", "complete"]).optional(),
}).refine(r => !r.purpose || !!r.snapshotId && (r.purpose !== "complete" || r.scope.kind === "saved"),
    "统计或补齐数据需要当前快照，补齐仅适用于已保存的表格。")
    .refine(r => !r.snapshotId || !r.automatic && !r.refresh, "已读取的快照不能同时请求刷新。")
export type ApiComponentRequest = z.input<typeof apiComponentRequestSchema>
export type ParsedApiComponentRequest = z.output<typeof apiComponentRequestSchema>
export const apiPageResultSchema = z.strictObject({
    calendar: workspaceQueryResultSchema.shape.calendar,
    grain: calendarBoundsSchema.shape.unit,
    transformRead: transformReadSchema.optional(),
    filterOptions: workspaceQueryResultSchema.shape.filterOptions,
    defaultSorts: workspaceQueryResultSchema.shape.defaultSorts,
    snapshotId: uuidSchema.optional(),
    replacedSnapshotId: uuidSchema.optional(),
    loaded: z.int().nonnegative().optional(),
    continuous: z.int().nonnegative().optional(),
    complete: z.boolean().optional(),
    evaluatedDay: z.iso.date().optional(),
    receivedAt: z.int().nonnegative().optional(),
    totalFailed: z.boolean().optional(),
    unknownEnd: z.boolean().optional(),
    rows: z.array(z.record(identifier, z.union([z.string().max(65536), z.number().finite(), z.boolean(), z.null()]))).max(200),
    total: z.int().nonnegative().optional(), more: z.boolean().optional(), cursor: z.string().max(100).optional(),
    partial: z.boolean(), truncated: z.boolean(),
})
export type ApiPageResult = z.infer<typeof apiPageResultSchema>
