import { z } from "zod"
import { fieldLabel } from "../../../shared/schemas/workspace-blocks/statistic-labels.js"

export const MAX_LABEL_REFS = 200
export const nameFieldsSchema = z.strictObject({
    labels: z.array(z.strictObject({ ref: z.string().min(1).max(16), label: fieldLabel })).min(1).max(MAX_LABEL_REFS),
})
