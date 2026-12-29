import { z } from "zod"
import { taskEvidenceKindSchema, taskEvidenceRoleSchema, taskEvidenceScopeSchema } from "../../../shared/schemas/task-progress.js"
import { identifier } from "../../../shared/schemas/table-query.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { workspaceControlSchema } from "../../../shared/schemas/workspace-blocks/layout.js"

// The model identifies the intended outputs. It cannot issue refs, supply raw
// values, or attach a task status as part of a target.
export const deliveryTargetSchema = z.strictObject({
    taskId: z.string().trim().min(1).max(64),
    kind: taskEvidenceKindSchema.describe("kind 填要核实的成果类型，随当前方案选择，可在重提时更换。不要填操作名。"),
    componentId: identifier.describe("最终组件 ID。借用布局填写接收方。复制时若副本 ID 尚未生成，componentId 与 sourceId 均填来源。"),
    intent: z.enum(["present", "added", "removed", "changed", "preserved"]).optional()
        .describe("默认 present。新增、移除、修改、保留分别与本轮起点比较。"),
    field: identifier.optional().describe("control 填输入字段；column、chart、metric 填实际输出字段。"),
    operator: workspaceControlSchema.shape.operator.optional(),
    scope: taskEvidenceScopeSchema.optional(),
    controlId: identifier.optional(),
    queryId: identifier.optional(),
    role: taskEvidenceRoleSchema.optional().describe("普通表格列的目标省略 role。仅 recordView 的实际展示位置或图表的 x、y、series、splitBy 才填 role。"),
    chartType: chartSchema.shape.chartType.optional(),
    sourceId: identifier.optional().describe("copy、borrow 的来源组件 ID。"),
    minEntries: z.number().int().min(1).optional(),
    check: z.literal("transform").optional().describe("草稿还需继续生成脚本时填 transform，指定对应的 field。"),
}).refine(t => !t.check || ["column", "chart", "metric", "count", "component"].includes(t.kind) &&
    t.intent !== "removed" && !!t.field, { path: ["check"],
    params: { publicReason: "尚需脚本的目标需指定对应字段。" } })
export type DeliveryTarget = z.infer<typeof deliveryTargetSchema>

export function needsField(kind: DeliveryTarget["kind"]) {
    return kind === "control" || kind === "column" ||
        kind === "chart" || kind === "metric"
}
