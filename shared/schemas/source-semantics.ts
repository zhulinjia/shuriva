import { z } from "zod"
import { textOrNumericType } from "../row-scope.js"
import { uuidSchema } from "./identifiers.js"
import { fixedFiltersSchema, workspaceAggregateFunctions } from "./workspace-query.js"

export const displayScaleUnits = { cents: "分", wan: "元" } as const
type Aggregate = typeof workspaceAggregateFunctions[number]

function allowsScale(fn?: Aggregate) {
    return fn !== "count" && fn !== "countDistinct"
}

export function supportsDisplayScale(type: string | undefined, fn?: Aggregate) {
    const kind = type && textOrNumericType(type)
    return (kind === "number" || kind === "integer") && allowsScale(fn)
}

export const fingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/)
const identifier = z.string().min(1).max(255)
const label = z.string().trim().min(1).max(100)
const entry = z.strictObject({ value: z.string().min(1).max(100), label })
function validZone(value: string) {
    if (value.startsWith("+") || value.startsWith("-")) return false
    try {
        new Intl.DateTimeFormat("en", { timeZone: value })
        return true
    } catch {
        return false
    }
}

const rule = z.strictObject({
    id: uuidSchema, table: identifier, field: identifier.optional(), label,
    description: z.string().trim().max(600), unit: z.string().trim().min(1).max(32).optional(),
    displayScale: z.enum(["cents", "wan"]).optional(),
    aliases: z.array(label.regex(/^[^\r\n]+$/)).min(1).max(12).optional(),
    timeZone: z.string().trim().min(1).max(100).refine(validZone, "请输入有效的 IANA 时区。").optional(),
    dictionary: z.array(entry).max(50).refine(items => new Set(items.map(i => i.value)).size === items.length).optional(),
    metric: z.strictObject({
        fn: z.enum(workspaceAggregateFunctions), filters: fixedFiltersSchema.default([]), timeField: identifier.optional(),
    }).optional(),
    status: z.enum(["suggestion", "confirmed"]), fingerprint: fingerprintSchema,
})
type Meaning = z.infer<typeof rule>
function checkMeaning(item: Pick<Meaning, "label" | "aliases" | "field" | "timeZone" | "unit" | "dictionary">, ctx: z.RefinementCtx) {
    if (!item.field && (item.unit || item.dictionary?.length || item.timeZone)) {
        ctx.addIssue({ code: "custom", path: ["field"], message: "单位、字典和业务时区需要指定字段。" })
    }
    const names = [item.label, ...item.aliases ?? []].map(name => name.toLowerCase())
    if (new Set(names).size !== names.length) {
        ctx.addIssue({ code: "custom", path: ["aliases"], message: "别名不能与名称或其他别名重复。" })
    }
}

export const businessRuleSchema = rule.superRefine(checkMeaning)
    .refine(item => !item.metric || !!item.field && !item.dictionary, "指标必须绑定字段，不能同时设置字典。")
    .superRefine(({ displayScale, field, metric, unit, timeZone, dictionary }, ctx) => {
        if (!displayScale) return
        const path = ["displayScale"]
        if (!field || !allowsScale(metric?.fn)) {
            ctx.addIssue({ code: "custom", path, message: "金额换算需要选择数值字段，不能用于计数指标。" })
        }
        if (dictionary || timeZone) {
            ctx.addIssue({ code: "custom", path, message: "金额换算不能与枚举字典或业务时区同时使用。" })
        }
        if (unit && unit !== displayScaleUnits[displayScale]) {
            ctx.addIssue({ code: "custom", path, message: "请核对金额换算的原值单位。" })
        }
    })
const meaning = rule.pick({ label: true, description: true, unit: true, dictionary: true, field: true, aliases: true, timeZone: true })
const proposal = meaning.extend({
    sourceId: uuidSchema, tableName: identifier, description: rule.shape.description.min(1),
})
export const ruleProposalInputSchema = proposal.superRefine(checkMeaning)
export const businessRuleProposalSchema = proposal.extend({
    sourceName: z.string().min(1).max(300), sourceRevision: z.int().nonnegative(),
    fileRevision: z.int().nonnegative().optional(), fingerprint: fingerprintSchema,
}).superRefine(checkMeaning)
export type BusinessRuleProposal = z.infer<typeof businessRuleProposalSchema>
export const ruleSummarySchema = meaning
    .extend({ metric: rule.shape.metric.unwrap().pick({ fn: true, timeField: true }).extend({ metricId: uuidSchema }).optional() })
export type RuleSummary = z.infer<typeof ruleSummarySchema>
export type BusinessRule = z.infer<typeof businessRuleSchema>
export const semanticsSchema = z.array(businessRuleSchema).max(300)
    .refine(rules => new Set(rules.map(r => r.id)).size === rules.length)
    .refine(rules => new Set(rules.map(r => JSON.stringify([r.table, r.field, r.label]))).size === rules.length)
    .refine(rules => JSON.stringify(rules).length <= 100_000)
export const ruleHistorySchema = z.array(z.object({ revision: z.int().nonnegative(), semantics: semanticsSchema })).max(10)
