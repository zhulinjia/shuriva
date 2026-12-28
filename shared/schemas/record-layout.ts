import { z } from "zod"
import { identifier } from "./workspace-query.js"

export const borrowLayoutSchema = z.strictObject({
    sourceId: identifier,
    fields: z.array(z.strictObject({ from: identifier, to: identifier })).min(1).max(100),
    formats: z.boolean().optional().describe("也借用通用值格式。保留目标已有格式。"),
})
export type BorrowLayout = z.infer<typeof borrowLayoutSchema>
export const reuseReviewSchema = z.discriminatedUnion("kind", [
    borrowLayoutSchema.extend({ kind: z.literal("borrow"), targetId: identifier }),
    z.strictObject({ kind: z.literal("copy"), sourceId: identifier, targetId: identifier }),
])
