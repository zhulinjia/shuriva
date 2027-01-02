import { z } from "zod"
import { workspaceLimits } from "../../../shared/workspace-limits.js"
import { MAX_EDIT_OPERATIONS } from "../../workspaces/editing/schemas/operations.js"

export const firstStageSchema = z.strictObject({
    more: z.literal(true).describe("暂存合法提案，后续可提交增量。"),
})
export const nextStageSchema = z.strictObject({
    from: z.string().min(1).max(64).describe("本轮最新 checkpoint.ref。"),
    more: z.boolean().optional().describe("继续暂存时填 true。"),
})


// Only the envelope is checked here. The exact active tool contract checks
// each entry and the combined document, including provider-specific reads.
const item = z.looseObject({})
export const stageCreationDeltaSchema = z.strictObject({
    layout: item.optional().describe("有布局时提交包含已暂存组件和新增组件的完整布局。"),
    queries: z.array(item).max(workspaceLimits.queries).describe("仅列新增查询，可为空数组。"),
    components: z.array(item).min(1).max(workspaceLimits.components).describe("仅列新增组件，可复用已暂存的 queryId。"),
})
export const stageEditDeltaSchema = z.strictObject({
    operations: z.array(item).min(1).max(MAX_EDIT_OPERATIONS),
})
