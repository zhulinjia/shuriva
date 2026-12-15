import { z } from "zod"

export const noteContextSchema = z.strictObject({
    executionId: z.uuid(),
    resourceId: z.string().min(1),
    table: z.string().min(1),
    key: z.int(),
    policy: z.string().min(1),
    version: z.int(),
})

export const noteSnapshotSchema = z.strictObject({
    before: z.string().nullable(),
    version: z.int(),
    fingerprint: z.string().min(1),
})
