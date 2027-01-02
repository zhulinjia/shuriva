import { z } from "zod"
import { identifier } from "../../../shared/schemas/table-query.js"
import { taskSubmissionSchema } from "../../../shared/schemas/task-progress.js"

// Hints only. Authorize and resolve each actual field on the final document.
export const pendingTransformsSchema = z.array(z.strictObject({
    componentId: identifier,
    field: identifier,
    taskId: taskSubmissionSchema.shape.items.element.shape.id.optional(),
})).min(1).describe("草稿后还需生成显示脚本时提供对应组件与输出字段。若关联已有待办，可填其 taskId。")

export type PendingTransforms = z.infer<typeof pendingTransformsSchema>
