import { z } from "zod"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../../shared/schemas/workspace.js"
import { deliveryTargetSchema } from "./delivery-target.js"

export const workspaceStageSchema = z.union([
    z.strictObject({ groups: z.array(z.array(deliveryTargetSchema.shape.taskId).min(1).max(40)).min(2).max(40) }),
    z.strictObject({ from: z.string().min(1).max(64) }),
]).describe("可选。首次分组用 groups，逐组列出全部任务 ID，依赖放在前组或同组。后续增量用 from 引用最近的 checkpoint.ref。每次仅列本组 targets。")

// Only the envelope is checked here. The exact active tool contract checks
// each entry and the combined document, including provider-specific reads.
const item = z.looseObject({})
export const stageCreationDeltaSchema = z.strictObject({
    queries: z.array(item).max(20).describe("仅列新增查询，可为空数组。"),
    components: z.array(item).min(1).max(40).describe("仅列新增组件，可复用已暂存的 queryId。"),
})
export const stageEditDeltaSchema = z.strictObject({
    operations: z.array(item).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT),
})
