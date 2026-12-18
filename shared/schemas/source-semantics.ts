import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { fixedFiltersSchema, workspaceAggregateFunctions } from "./workspace-query.js"

export const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/)
const identifier = z.string().min(1).max(255)
const label = z.string().trim().min(1).max(100)
const entry = z.strictObject({ value: z.string().min(1).max(100), label })
const rule = z.strictObject({
    id: uuidSchema, table: identifier, field: identifier.optional(), label,
    description: z.string().trim().max(600), unit: z.string().trim().min(1).max(32).optional(),
    dictionary: z.array(entry).max(50).refine(items => new Set(items.map(i => i.value)).size === items.length).optional(),
    metric: z.strictObject({
        fn: z.enum(workspaceAggregateFunctions), filters: fixedFiltersSchema.default([]), timeField: identifier.optional(),
    }).optional(),
    status: z.enum(["suggestion", "confirmed"]), fingerprint: fingerprintSchema,
})
export const businessRuleSchema = rule.refine(item => item.field || (!item.unit && !item.dictionary?.length))
    .refine(item => !item.metric || !!item.field && !item.dictionary, "指标必须绑定字段，不能同时设置字典。")
export const ruleSummarySchema = rule.pick({ label: true, description: true, unit: true, dictionary: true, field: true })
    .extend({ metric: rule.shape.metric.unwrap().pick({ fn: true, timeField: true }).extend({ metricId: uuidSchema }).optional() })
export type RuleSummary = z.infer<typeof ruleSummarySchema>
export type BusinessRule = z.infer<typeof businessRuleSchema>
export const semanticsSchema = z.array(businessRuleSchema).max(300)
    .refine(rules => new Set(rules.map(r => r.id)).size === rules.length)
    .refine(rules => new Set(rules.map(r => JSON.stringify([r.table, r.field, r.label]))).size === rules.length)
    .refine(rules => JSON.stringify(rules).length <= 100_000)
export const ruleHistorySchema = z.array(z.object({ revision: z.int().nonnegative(), semantics: semanticsSchema })).max(10)
