import { z } from "zod"
import { hasValidAdminPasswordLength } from "../admin-password.js"

export const loginSchema = z.strictObject({
    username: z.string().min(1).max(120),
    password: z.string().refine(hasValidAdminPasswordLength),
})

export type LoginInput = z.infer<typeof loginSchema>
export const publicSessionSchema = z.object({ username: z.string().min(1), browserTransforms: z.literal(true).optional() })
export type PublicSession = z.infer<typeof publicSessionSchema>

export const revokeOtherSessionsInputSchema = z.undefined()
export const revokedSessionsSchema = z.strictObject({ revoked: z.int().nonnegative() })
