import { uuidSchema } from "./identifiers.js"
import { z } from "zod"

const group = z.string().trim().max(60).regex(/^[^\p{Cc}]*$/u)
const version = { revision: z.int().positive(), organizationRevision: z.int().nonnegative() }

export const workspaceManageSchema = z.discriminatedUnion("action", [
    z.strictObject({ ...version, action: z.literal("favorite"), favorite: z.boolean() }),
    z.strictObject({ ...version, action: z.literal("group"), group }),
    z.strictObject({ ...version, action: z.literal("trash") }),
    z.strictObject({ ...version, action: z.literal("restore") }),
])
export const workspaceManagedSchema = z.strictObject({ ok: z.literal(true) })
export type WorkspaceManage = z.infer<typeof workspaceManageSchema>

export const workspaceSummarySchema = z.strictObject({
    id: uuidSchema,
    revision: version.revision,
    organizationRevision: version.organizationRevision,
    favorite: z.boolean(),
    group: group.min(1).optional(),
    trashedAt: z.iso.datetime().optional(),
    updatedAt: z.string(),
    title: z.string(),
    description: z.string(),
    datasourceIds: z.array(uuidSchema),
    componentCount: z.number().int().nonnegative(),
    unavailable: z.boolean(),
})

export const workspaceSummaryListSchema = z.array(workspaceSummarySchema)

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>
