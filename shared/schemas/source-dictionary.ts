import { z } from "zod"
import { dictionaryLimits } from "../dictionary-limits.js"
import { tableTones } from "./workspace-blocks/table-format.js"

const identifier = z.string().min(1).max(255)
const scalar = z.union([z.string().min(1).max(dictionaryLimits.valueLength).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u), z.int(), z.boolean()])
const label = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
const color = z.enum(tableTones)
const revision = z.int().nonnegative()
const binding = z.string().regex(/^[a-f0-9]{64}$/)
const target = { table: identifier, field: identifier }

export const dictionaryMappingSchema = z.strictObject({ value: scalar, label, color: color.optional() })
export const dictionarySummarySchema = z.strictObject({
    ...target, count: z.int().min(0).max(dictionaryLimits.capacity), disabled: z.boolean(),
    reuse: z.enum(["labels", "distinct_colors", "incomplete"]).optional(),
})
export const sourceDictionarySchema = z.strictObject({
    revision, binding, disabled: z.boolean(),
    entries: z.array(dictionaryMappingSchema.extend({
        manualLabel: z.literal(true).optional(), manualColor: z.literal(true).optional(),
    })).max(dictionaryLimits.capacity),
    removed: z.array(scalar).max(dictionaryLimits.capacity),
}).refine(row => row.entries.length + row.removed.length <= dictionaryLimits.capacity, "字典容量不足，已移除项仍占用容量。")

const change = z.strictObject({
    revision, binding, action: z.enum(["edit", "remove", "disable", "enable", "reset"]),
    value: scalar.optional(), label: label.optional(), color: color.nullish(),
}).refine(item => {
    const attributes = item.label !== undefined || item.color !== undefined
    if (item.action === "edit") return item.value !== undefined && attributes
    if (attributes) return false
    if (item.action === "remove") return item.value !== undefined
    return item.action === "reset" || item.value === undefined
}, "请核对要修改的取值、显示名称和颜色。")

export const dictionaryRequestSchema = z.strictObject({
    ...target, metadataRevision: revision, fileRevision: z.int().positive().optional(), change: change.optional(),
})
export type DictionaryMapping = z.infer<typeof dictionaryMappingSchema>
export type DictionarySummary = z.infer<typeof dictionarySummarySchema>
export type SourceDictionary = z.infer<typeof sourceDictionarySchema>
export type DictionaryRequest = z.infer<typeof dictionaryRequestSchema>

// A conversational proposal is always a single existing entry. Changes still
// go through the authenticated source editor after an explicit user action.
export const dictionaryProposalSchema = z.strictObject({
    sourceId: z.uuid(), sourceName: z.string().min(1), current: dictionaryMappingSchema,
    request: dictionaryRequestSchema.extend({ change: change.refine(item => item.action === "edit") }),
}).refine(item => item.current.value === item.request.change.value)
export type DictionaryProposal = z.infer<typeof dictionaryProposalSchema>
