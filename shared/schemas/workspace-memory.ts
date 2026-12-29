import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { taskProgressSchema } from "./task-progress.js"

const revision = z.int().positive()
const memoryRevision = z.int().nonnegative()
const reference = z.string().trim().min(1).max(255)
export const maxWorkspaceTasks = 32
export const maxWorkspaceRules = 128
export const taskReceiptSchema = uuidSchema
export const resumeTaskSchema = z.strictObject({ id: uuidSchema, revision, memoryRevision })

export const ruleContentSchema = z
    .strictObject({
        title: z.string().trim().min(1).max(64),
        requirement: z.string().trim().min(1).max(300),
        componentId: reference.optional(),
        queryId: reference.optional(),
        overrides: uuidSchema.optional(),
    })
    .refine((r) => !(r.queryId && r.componentId) && (!r.overrides || !!(r.queryId || r.componentId)))

export const ruleProposalSchema = z.strictObject({
    rule: ruleContentSchema,
    replaces: uuidSchema.optional(),
    memoryRevision,
    workspaceRevision: revision,
})
export const ruleProposalsSchema = z.array(ruleProposalSchema).min(1).max(maxWorkspaceRules)
export const ruleStatusSchema = z.enum(["confirmed", "disabled", "needs_review"])
export const savedRuleSchema = ruleContentSchema.safeExtend({
    id: uuidSchema,
    revision,
    status: ruleStatusSchema,
    sourceIds: z.array(uuidSchema),
})
export const savedTaskSchema = z.strictObject({
    id: uuidSchema,
    revision,
    workspaceRevision: revision,
    goal: z.enum(["create", "edit"]),
    allOrNothing: z.boolean(),
    status: z.enum(["active", "paused", "cancelled", "completed"]),
    progress: taskProgressSchema,
    needsReview: z.array(z.string()),
    missingComponents: z.array(z.string()),
})
const base = { workspaceRevision: revision, memoryRevision }
export const workspaceMemorySchema = z.strictObject({
    ...base,
    tasks: z.array(savedTaskSchema),
    rules: z.array(savedRuleSchema),
    restrictedSet: z.string().length(64).optional(),
    restrictedTasks: z.int().nonnegative(),
    restrictedRules: z.int().nonnegative(),
})
export const memoryChangeSchema = z.discriminatedUnion("action", [
    z.strictObject({ ...base, action: z.literal("resumeItem"), id: uuidSchema, revision, itemId: z.string().trim().min(1).max(64) }),
    z.strictObject({
        ...base,
        action: z.literal("clearRestricted"),
        restrictedSet: z.string().length(64),
        restrictedTasks: z.int().nonnegative(),
        restrictedRules: z.int().nonnegative(),
    }),
    z.strictObject({
        ...base,
        action: z.literal("task"),
        id: uuidSchema,
        revision,
        state: z.enum(["pause", "resume", "cancel", "remove"]),
    }),
    z.strictObject({
        ...base,
        action: z.literal("saveRule"),
        rule: ruleContentSchema,
        replace: z.strictObject({ id: uuidSchema, revision }).optional(),
    }),
    z.strictObject({ ...base, action: z.literal("rule"), id: uuidSchema, revision, state: z.enum(["enable", "disable", "remove"]) }),
])
export type RuleContent = z.infer<typeof ruleContentSchema>
export type RuleProposal = z.infer<typeof ruleProposalSchema>
export type SavedRule = z.infer<typeof savedRuleSchema>
export type SavedTask = z.infer<typeof savedTaskSchema>
export type WorkspaceMemory = z.infer<typeof workspaceMemorySchema>
export type MemoryChange = z.infer<typeof memoryChangeSchema>
