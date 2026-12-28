import { z } from "zod"
import { taskEvidenceKindSchema, taskEvidenceRoleSchema, taskEvidenceScopeSchema } from "../../../shared/schemas/task-progress.js"
import { identifier } from "../../../shared/schemas/table-query.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { workspaceControlSchema } from "../../../shared/schemas/workspace-blocks/layout.js"

// The model identifies the intended outputs. It cannot issue refs, supply raw
// values, or attach a task status as part of a target.
export const deliveryTargetSchema = z.strictObject({
    taskId: z.string().trim().min(1).max(64),
    kind: taskEvidenceKindSchema.describe("kind 填要核实的成果类型，按对应事项的 proof 选择。不要填操作名。"),
    componentId: identifier.describe("最终组件 ID。复制或借用布局时填写接收方。"),
    intent: z.enum(["present", "added", "removed", "changed", "preserved"]).optional()
        .describe("默认 present。新增、移除、修改、保留分别与本轮起点比较。"),
    field: identifier.optional().describe("control 填输入字段；column、dictionary、color、chart、metric 填实际输出字段。"),
    operator: workspaceControlSchema.shape.operator.optional(),
    scope: taskEvidenceScopeSchema.optional(),
    controlId: identifier.optional(),
    queryId: identifier.optional(),
    role: taskEvidenceRoleSchema.optional().describe("普通表格列的目标省略 role。仅 recordView 的实际展示位置或图表的 x、y、series、splitBy 才填 role。"),
    chartType: chartSchema.shape.chartType.optional(),
    sourceId: identifier.optional().describe("copy、borrow 的来源组件 ID。"),
    colors: z.enum(["distinct", "none"]).optional().describe("仅字典和配色目标使用。dictionary 加 distinct 同时核实译名与不同颜色，去色用 none。"),
    minEntries: z.number().int().min(1).max(100).optional(),
    minDistinct: z.number().int().min(1).max(100).optional(),
    check: z.literal("display").optional().describe("仅核实可见列的内置格式时填 display，kind 用 column。修改已有格式时同时填 intent=changed。"),
}).refine(t => !t.check || t.kind === "column" && t.intent !== "removed", { path: ["check"],
    params: { publicReason: "只有仍需展示的列才能核实内置格式。" } })
export type DeliveryTarget = z.infer<typeof deliveryTargetSchema>

export function needsField(kind: DeliveryTarget["kind"]) {
    return kind === "control" || kind === "column" || kind === "dictionary" || kind === "color" ||
        kind === "chart" || kind === "metric"
}
