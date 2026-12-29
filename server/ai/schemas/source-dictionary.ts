import { z } from "zod"
import { dictionaryLimits } from "../../../shared/dictionary-limits.js"
import { dictionaryMappingSchema, type DictionaryMapping } from "../../../shared/schemas/source-dictionary.js"
import type { Feedback } from "../validation-feedback.js"
import type { WorkspaceModelOptions } from "../workspace-model.js"

// The model receives only the presently authorized missing values of this
// single field. Neither an existing mapping nor a returned key is authoritative.
export type DictionaryInput = {
    table: string
    field: string
    businessRole: string
    usedColors: NonNullable<DictionaryMapping["color"]>[]
    values: { index: number; value: DictionaryMapping["value"] }[]
}

export const generatedDictionarySchema = z.strictObject({
    mappings: z.array(z.strictObject({
        index: z.int().min(1).max(dictionaryLimits.extended),
        label: dictionaryMappingSchema.shape.label.nullable().describe("简短显示名称。不可靠时填 null。"),
        color: dictionaryMappingSchema.shape.color.nullish().describe("类别适合时推荐颜色，同一字段内尽量彼此不同。"),
    })).min(1).max(dictionaryLimits.extended),
})

export type DictionaryGenerator = (
    input: DictionaryInput, signal: AbortSignal, beforeSend: (bytes: number) => void,
    validation?: Feedback[], usage?: Pick<WorkspaceModelOptions, "onTokens" | "maxOutputTokens">,
) => Promise<unknown>
