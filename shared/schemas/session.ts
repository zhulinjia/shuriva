import { z } from "zod"

export const loginSchema = z.strictObject({
    username: z.string().min(1).max(120),
    password: z.string().min(1).max(1024),
})

export type LoginInput = z.infer<typeof loginSchema>
export const publicSessionSchema = z.object({ username: z.string().min(1) })
export type PublicSession = z.infer<typeof publicSessionSchema>
