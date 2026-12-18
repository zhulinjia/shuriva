import { z } from "zod"
import { workspaceProposalSchema } from "../../../shared/schemas/workspace.js"
import { workspaceOperationsSchema } from "../../workspaces/editing/schemas/operations.js"
import { countEditSchema } from "./model-output.js"
import { proposalSchema } from "./workspace-tool-input.js"

// Guidance only. The execution boundary retains the raw candidate for validation and bounded repair.
const regularDocument = workspaceProposalSchema.omit({ apiActions: true })
const creation = proposalSchema.extend({ mode: z.literal("create"), candidate: regularDocument })
const withApiActions = creation.extend({ candidate: workspaceProposalSchema.extend({
    apiActions: workspaceProposalSchema.shape.apiActions.describe("用已发现的写操作生成手动表单或按钮。仅填 id、datasourceId 和 operationId。仅有操作时 queries 和 components 都传空数组。实际值由用户填写，每次执行须单独确认。"),
}) })
const replacement = creation.extend({ mode: z.literal("replace") })
const operations = proposalSchema.extend({ mode: z.literal("operations"), candidate: workspaceOperationsSchema })
const editing = proposalSchema.extend({
    mode: proposalSchema.shape.mode.exclude(["count"]), candidate: z.union([workspaceOperationsSchema, regularDocument]),
})

export const proposalParameters = {
    creation, withApiActions, replacement, operations, editing,
    count: z.strictObject({ mode: z.literal("count"), candidate: countEditSchema }),
    initial: {
        insert: proposalSchema.extend({ mode: operations.shape.mode }),
        new: proposalSchema.extend({ mode: creation.shape.mode }),
        edit: proposalSchema.extend({ mode: editing.shape.mode }),
    },
}
