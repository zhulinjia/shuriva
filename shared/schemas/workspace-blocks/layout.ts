import { z } from "zod"

export const workspaceWidthSchema = z.enum(["full", "half", "third", "twoThirds", "quarter"])
export const layoutShape = {
    layout: z.strictObject({ width: workspaceWidthSchema }).optional(),
}
