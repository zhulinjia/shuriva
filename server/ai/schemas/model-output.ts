import { z } from "zod"
import { installedCountDisplaySchema } from "../../../shared/schemas/count-display.js"
import {
    countSchema, documentQueries, interactiveDocument, querySchema, workspaceDocumentSchema, workspaceV2DocumentSchema,
} from "../../../shared/schemas/workspace.js"

export const connectionReplySchema = z.object({ ok: z.literal(true) }).strict()

export const countEditSchema = countSchema.pick({ title: true, filters: true }).partial().extend({
    display: installedCountDisplaySchema.nullable().optional().describe("指定展示类型和属性，传 null 恢复普通计数展示。"),
}).refine((edit) => Object.keys(edit).length > 0, { message: "请提供需要变更的属性。" })

// Structured-output providers need an object at the wire schema root.
export const workspaceDraftOutputSchema = interactiveDocument
    .extend({
        version: z.union([z.literal(1), z.literal(2)]).describe("使用运行时绑定时为 2。局部修改保留原版本，直至需要新能力。"),
        // Request explicit pagination on the wire to keep the provider grammar within its optional-property budget.
        queries: documentQueries(querySchema.meta({ required: ["id", "datasourceId", "table", "fields", "limit", "offset"] })),
    })
    .transform((document, context) => {
        const parsed = workspaceDocumentSchema.safeParse(document)
        if (parsed.success) return parsed.data
        for (const { path, message } of parsed.error.issues) context.addIssue({ code: "custom", path, message })
        return z.NEVER
    })
    // Require all top-level fields on the wire to fit the provider optional-property budget.
    .meta({ required: Object.keys(workspaceV2DocumentSchema.shape) })
