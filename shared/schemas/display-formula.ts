import { z } from "zod"
import { displayRuleSchema } from "./workspace-blocks/display-plan.js"

export const DISPLAY_FORMULA_BYTES = 2048
const lengthInBytes = new TextEncoder()

// No document, row, credentials or data source on this editing-only boundary.
export const displayFormulaInputSchema = z.strictObject({
    source: z.string().min(1).max(DISPLAY_FORMULA_BYTES)
        .refine((source) => !!source.trim() && lengthInBytes.encode(source).byteLength <= DISPLAY_FORMULA_BYTES),
})

export const displayFormulaResultSchema = z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), rule: displayRuleSchema }),
    z.strictObject({ ok: z.literal(false), message: z.string().min(1).max(320), line: z.int().positive(), column: z.int().positive() }),
])
export type DisplayFormulaResult = z.infer<typeof displayFormulaResultSchema>
