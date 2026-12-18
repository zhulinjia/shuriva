import { z } from "zod"

export const duplicateWorkspaceSchema = z.strictObject({
    revision: z.int().positive(),
    title: z.string().trim().min(1).max(120),
})

export type DuplicateWorkspace = z.infer<typeof duplicateWorkspaceSchema>
