import { z } from "zod"
import { identifier } from "./table-query.js"
import { transformLimits } from "./browser-transform.js"

// Model-authored, disposable checks. These inputs are never mixed with
// authorized rows, stored lookup values, or a saved transform descriptor.
const scalar = z.union([z.string(), z.number().finite(), z.null()])
export const transformExampleSchema = z.strictObject({
    inputs: z.array(z.record(identifier, z.union([scalar, z.boolean()]))).min(1).max(transformLimits.rows),
    expected: z.array(scalar).optional(),
}).refine(({ inputs, expected }) => !expected || inputs.length === expected.length)
export type TransformExample = z.infer<typeof transformExampleSchema>
