import { z } from "zod"
import { statisticCommand, tableSettings } from "../../workspaces/editing/schemas/edit-commands.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { drilldownSchema } from "./workspace-tool-input.js"

const componentId = chartSchema.shape.id
const title = chartSchema.shape.title.optional()
const { kind: _kind, ...labelSettings } = statisticCommand.shape
export const labelColumns = z.strictObject({ type: z.literal("columns.label"), componentId, ...tableSettings,
    part: z.literal("subview").optional() })
export const ownedOperations = [
    z.strictObject({ type: z.literal("component.copy"), componentId }),
    z.strictObject({ type: z.literal("component.derive"), componentId: componentId.describe("已有图表的 id。派生自表格时使用 component.add 并给出 deriveFrom。"), title, chartType: chartSchema.shape.chartType,
        position: z.enum(["before", "after", "start", "end"]).optional() }),
    z.strictObject({ type: z.literal("action.remove"), componentId, actionId: actionParamsSchema.shape.actionId }),
    z.strictObject({ type: z.literal("fields.label"), ...labelSettings }),
    labelColumns,
] as const
export const ownedOperation = z.discriminatedUnion("type", ownedOperations)
export const drilldownEdit = drilldownSchema.partial().extend({
    fields: z.union([drilldownSchema.shape.fields, z.literal("all")]).optional(),
    ...tableSettings,
}).refine(value => Object.keys(value).length > 0)
export const protectedChanges = {
    drilldown: drilldownEdit.nullish(),
    rowDetail: z.strictObject({ title }).optional(),
    rowEdit: z.boolean().optional(),
}
export const ownedPatch = z.strictObject({ type: z.literal("component.update"), componentId,
    changes: z.strictObject(protectedChanges).refine(value => Object.keys(value).length === 1) })
