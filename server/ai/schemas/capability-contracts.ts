import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { editPlanSchema } from "../../workspaces/editing/schemas/edit-plan.js"
import { modelReadSchema } from "./workspace-tool-input.js"
import { componentContracts, operationContracts } from "./proposal-parameters.js"

// Only static model input shapes may be requested here. Looking up a shape
// does not discover a record, verify a binding or grant a write capability.
export const contracts = new Map<string, z.ZodType>([
    ["query", modelReadSchema],
    ["actions", workspaceProposalSchema.shape.actions],
    ...componentContracts.map(entry => ["component." + entry.shape.type.value, entry] as const),
    ...operationContracts.map(entry => ["operation." + entry.shape.type.value, entry] as const),
    ...editPlanSchema.shape.actions.element.options.map(entry => ["plan." + entry.shape.kind.value, entry] as const),
])

export const listCapabilitiesInputSchema = z
    .object({
        sourceId: uuidSchema.optional(),
        category: z.enum(["query", "component", "interaction", "action", "edit", "sql", "display"]).optional(),
        contract: z.enum([...contracts.keys()]).optional().describe("选择一个参数定义，省略 category 时只返回该定义。"),
    })
    .strict()
