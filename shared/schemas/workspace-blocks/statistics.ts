import { z } from "zod"
import { identifier } from "./common.js"
import { valueFormatSchema } from "./value-format.js"

const label = z.string().trim().min(1).max(120)
export const sectionsSchema = z.array(z.strictObject({
    title: label,
    fields: z.array(z.strictObject({ field: identifier, label: label.optional(), format: valueFormatSchema.optional() })).min(1).max(100),
})).min(1).max(20)
export const kpiSchema = z.strictObject({
    target: z.number().positive().optional(),
    baseline: z.number().optional(),
    warning: z.strictObject({ operator: z.enum(["lt", "gt"]), value: z.number() }).optional(),
    openPanel: identifier.optional(),
}).refine(item => Object.values(item).some(value => value !== undefined))
export type Kpi = z.infer<typeof kpiSchema>
