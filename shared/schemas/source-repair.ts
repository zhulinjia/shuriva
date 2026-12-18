import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { identifier } from "./table-query.js"

export const SOURCE_IMPACT_PAGE_SIZE = 20
export const SOURCE_REPAIR_CHOICE_LIMIT = 20
const revision = z.int().positive()
const confirm = z.string().regex(/^[0-9]{13}\.[a-f0-9]{64}$/)
const component = { componentId: identifier, title: z.string().min(1).max(120) }
const mapping = z.strictObject({ table: identifier, from: identifier, to: identifier })
const issue = z.strictObject({
    ...component, table: identifier, field: identifier.optional(), reason: z.string().min(1).max(500),
    choices: z.array(identifier).max(SOURCE_REPAIR_CHOICE_LIMIT).optional(),
})
export const sourceImpactQuerySchema = z.strictObject({
    cursor: z.string().regex(/^(?:0|[1-9]\d{0,15})$/).transform(Number).pipe(z.int().nonnegative()).optional(),
})
export const sourceImpactSchema = z.strictObject({
    items: z.array(z.strictObject({
        workspaceId: uuidSchema, title: z.string().min(1).max(120), revision, issues: z.array(issue),
    })).max(SOURCE_IMPACT_PAGE_SIZE),
    nextCursor: z.int().positive().optional(),
})
export const sourceRepairSchema = z.strictObject({
    workspaceId: uuidSchema, revision, confirm: confirm.optional(),
    mappings: z.array(mapping).min(1).max(100).refine(items => items.every(m => m.from !== m.to) &&
        new Set(items.map(m => JSON.stringify([m.table, m.from]))).size === items.length &&
        new Set(items.map(m => JSON.stringify([m.table, m.to]))).size === items.length),
})
export const sourceRepairResultSchema = z.strictObject({
    revision, confirm: confirm.optional(), changes: z.array(mapping.extend(component)).min(1),
})
export type SourceImpact = z.infer<typeof sourceImpactSchema>
export type SourceRepair = z.infer<typeof sourceRepairSchema>
export type SourceRepairResult = z.infer<typeof sourceRepairResultSchema>
