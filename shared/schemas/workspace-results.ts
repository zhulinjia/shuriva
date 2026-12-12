import { z } from "zod"

export type WorkspaceCellValue = string | number | boolean | null | WorkspaceCellValue[] | { [key: string]: WorkspaceCellValue }
export type WorkspaceQueryRow = Record<string, WorkspaceCellValue>

// The HTTP client has decoded JSON. Keep the row references for rendering large results.
const rows = z.custom<WorkspaceQueryRow[]>((value) =>
    Array.isArray(value) && value.every((row) => row !== null && typeof row === "object" && !Array.isArray(row)),
)

export const workspaceQueryResultSchema = z.object({
    rows,
    hasMore: z.unknown().optional().transform((value) => value === true),
})

export const workspaceQueryPageSchema = workspaceQueryResultSchema.extend({ hasMore: z.boolean() })
