import { z } from "zod"
import { identifier } from "./common.js"
import { warningOperatorSchema } from "./warning.js"

const label = z.string().trim().min(1).max(120)
export const sectionsSchema = z.array(z.strictObject({
    title: label,
    fields: z.array(z.strictObject({ field: identifier, label: label.optional() })).min(1).max(100),
})).min(1).max(20)
export const kpiSchema = z.strictObject({
    target: z.number().positive().optional(),
    baseline: z.number().optional(),
    warning: z.strictObject({ operator: warningOperatorSchema, value: z.number() }).optional(),
}).refine(item => Object.values(item).some(value => value !== undefined))
export type Kpi = z.infer<typeof kpiSchema>
