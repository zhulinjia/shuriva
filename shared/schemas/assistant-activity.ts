import { z } from "zod"

export const activitySchema = z.strictObject({
    kind: z.enum(["tool", "model", "reuse", "system"]),
    tool: z.string().min(1).max(64),
    code: z.string().min(1).max(48),
    elapsedMs: z.int().nonnegative().optional(),
})
export const assistantActivitySchema = z.array(activitySchema).max(96)
export type AssistantActivity = z.infer<typeof activitySchema>
