import { orderBySchema } from "./table-query.js"
import { calendarBoundsSchema } from "./time-range.js"
import { z } from "zod"
import { publicDatasourceSchema } from "./datasource.js"
import { uuidSchema } from "./identifiers.js"
import { transformReadSchema } from "./transform-access.js"

export type WorkspaceCellValue = string | number | boolean | null | WorkspaceCellValue[] | { [key: string]: WorkspaceCellValue }
export type WorkspaceQueryRow = Record<string, WorkspaceCellValue>

// The HTTP client has decoded JSON. Keep the row references for rendering large results.
const rows = z.custom<WorkspaceQueryRow[]>((value) =>
    Array.isArray(value) && value.every((row) => row !== null && typeof row === "object" && !Array.isArray(row)),
)

const filterOptionSchema = z.strictObject({
    field: z.string().min(1).max(255),
    // Only the SQL compiler can associate a pre-projection input with a visible output.
    outputField: z.string().min(1).max(255).optional(),
    date: z.literal(true).optional(),
    equalityOnly: z.literal(true).optional(),
    values: z.array(z.string().min(1).max(128)).min(1).max(64).optional(),
})
export type FilterOption = z.infer<typeof filterOptionSchema>

export const workspaceQueryResultSchema = z.object({
    rows,
    calendar: calendarBoundsSchema.optional(),
    transformRead: transformReadSchema.optional(),
    defaultHidden: z.array(z.string()).optional(),
    filterOptions: z.array(filterOptionSchema).optional(),
    defaultSorts: z.array(orderBySchema).optional(),
    disabledFields: z.object({ filter: z.array(z.string()), sort: z.array(z.string()) }).optional(),
    hasMore: z.unknown().optional().transform((value) => value === true),
})

export const workspaceQueryPageSchema = workspaceQueryResultSchema.extend({ hasMore: z.boolean() })
export const workspaceQueryTotalSchema = z.strictObject({ total: z.int().nonnegative() })

export const queryDetailsSchema = z.strictObject({
    datasourceId: uuidSchema,
    engine: publicDatasourceSchema.shape.engine,
    table: z.string(),
    mode: z.enum(["rows", "count", "tableTotal"]),
    sql: z.string().min(1).nullable(),
    parameters: z.array(z.strictObject({ type: z.enum(["string", "number", "boolean", "null"]) })),
    page: z.strictObject({ limit: z.int().positive(), offset: z.int().nonnegative(), extraRow: z.boolean() }).optional(),
    features: z.array(z.enum(["custom", "group", "distinct", "filters", "sort", "link", "related", "selection"])),
}).refine(detail => detail.sql !== null || !detail.parameters.length && !detail.features.length)
export type QueryDetails = z.infer<typeof queryDetailsSchema>
