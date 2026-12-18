import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { storageVersion } from "../../storage-format.js"

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const file = z.strictObject({ bytes: z.int().positive(), sha256: digest })
export const manifestSchema = z.strictObject({
    format: z.literal("shuriva-offline-v1"), version: z.literal(storageVersion),
    database: file, snapshots: z.array(file.extend({ id: uuidSchema, revision: z.int().positive() })),
})
export const signedManifestSchema = z.strictObject({ manifest: manifestSchema, signature: digest })
export type Manifest = z.infer<typeof manifestSchema>
