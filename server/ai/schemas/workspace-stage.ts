import { z } from "zod"
import { workspaceLimits } from "../../../shared/workspace-limits.js"
import { MAX_TASK_ITEMS } from "../../../shared/schemas/task-progress.js"
import { MAX_EDIT_OPERATIONS } from "../../workspaces/editing/schemas/operations.js"
import { deliveryTargetSchema } from "./delivery-target.js"

const groups = z.array(z.array(deliveryTargetSchema.shape.taskId).min(1).max(MAX_TASK_ITEMS)).min(1).max(MAX_TASK_ITEMS)
    .describe("从本组开始的任务 ID 分组，可只列本组，单项可跨组。依赖放在前组或同组。")
const more = z.boolean().optional().describe("本组事项还要继续时填 true，先暂存。")
export const firstStageSchema = z.strictObject({ groups, more })
export const nextStageSchema = z.strictObject({
    from: z.string().min(1).max(64).describe("最新 checkpoint.ref，可附 groups 重排未提交的组。"),
    groups: groups.optional(), more,
})

// Only the envelope is checked here. The exact active tool contract checks
// each entry and the combined document, including provider-specific reads.
const item = z.looseObject({})
export const stageCreationDeltaSchema = z.strictObject({
    queries: z.array(item).max(workspaceLimits.queries).describe("仅列新增查询，可为空数组。"),
    components: z.array(item).min(1).max(workspaceLimits.components).describe("仅列新增组件，可复用已暂存的 queryId。"),
})
export const stageEditDeltaSchema = z.strictObject({
    operations: z.array(item).min(1).max(MAX_EDIT_OPERATIONS),
})
