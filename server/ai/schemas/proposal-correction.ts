import { z } from "zod"
import { bindingKindSchema } from "../../../shared/schemas/workspace.js"
import { identifier } from "../../../shared/schemas/workspace-blocks/common.js"
import { layoutContainerSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { sqlReadInputSchema, validateSqlSchema } from "./workspace-tool-input.js"

export const proposalBindingKindSchema = bindingKindSchema.or(z.enum(["count_aggregate", "control_field", "control_query"]))

const path = z.array(z.union([z.string().min(1), z.int().nonnegative()])).min(1).max(16)
// Only recognized SQL definitions are projected back after rejection. Inputs
// and unrelated properties stay on the private proposal revision.
export const submittedReadSchema = sqlReadInputSchema.omit({ inputs: true })
    .extend({ limit: sqlReadInputSchema.shape.limit.removeDefault().optional() }).strip()
export const submittedStatementSchema = validateSqlSchema.strip()

// The executor resolves each path against the active server-side revision.
export function supportsProposalEdit(pathParts: (string | number)[]) {
    return !pathParts.includes("*") && path.safeParse(pathParts).success
}
const inspectionPart = z.strictObject({
    section: z.enum(["overview", "issues", "component", "operation", "query", "layout", "changes"]),
    index: z.int().nonnegative().optional().describe("component、operation、query 在候选数组中的下标，从 0 起。"),
    cursor: z.int().nonnegative().optional().describe("仅使用上页返回的 nextCursor。"),
})
export const proposalInspectionSchema = z.strictObject({
    revision: z.int().positive(),
    items: z.array(inspectionPart).min(1).describe("同一修订的查看项，按顺序返回 pages。每项独立分页。"),
})

// Only the model's own structural references, before server-side enrichment.
const owner = z.object({ componentId: identifier })
export const submittedLayoutSchema = z.object({
    layout: layoutContainerSchema,
    components: z.array(z.object({
        id: identifier, rowFrom: owner.optional(), rowsFrom: owner.optional(),
        subview: z.object({ ownerId: identifier }).optional(),
    })),
})

const member = submittedLayoutSchema.shape.components.element.extend({
    type: z.string(), queryId: identifier.optional(),
    form: z.never().optional(), transforms: z.never().optional(), recordEdit: z.never().optional(),
})
export const renameCandidateSchema = submittedLayoutSchema.extend({
    layout: submittedLayoutSchema.shape.layout.optional(), components: z.array(member),
    actions: z.array(z.object({ trigger: z.object({ componentId: identifier }) })).optional(),
    apiActions: z.never().optional(), sqlActions: z.never().optional(),
})


export const proposalCorrectionSchema = z.strictObject({
    revision: z.int().positive(),
    edits: z.array(z.discriminatedUnion("op", [
        z.strictObject({ op: z.literal("rename_component"), option: z.int().nonnegative() })
            .describe("只选本修订 componentRenames 的 option，修正重复的组件标识。不要传标识或路径。"),
        z.strictObject({ op: z.literal("apply_binding"), option: z.int().nonnegative() })
            .describe("选用当前 bindingOptions 中的 option，应用列明的绑定修改。"),
        z.strictObject({ op: z.literal("set"), path, value: z.unknown() }),
        z.strictObject({ op: z.literal("remove"), path }),
        z.strictObject({ op: z.literal("place_component"), path, componentIndex: z.int().nonnegative() })
            .describe("仅照抄 layoutEdits。将漏放的组件补到 children 末尾或改正错误的组件引用。"),
        z.strictObject({ op: z.literal("keep_declared"), path })
            .describe("仅用于 objects 中的完整 path。确认已声明属性足以表达需求后，保留它们的原值并舍弃未声明属性。不得附带 value。"),
    ])).min(1),
})
