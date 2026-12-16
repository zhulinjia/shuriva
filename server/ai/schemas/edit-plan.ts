import { querySchema } from "../../../shared/schemas/workspace-query.js"
import { actionParamsSchema } from "../../../shared/schemas/action-binding.js"
import { workspaceWidthSchema } from "../../../shared/schemas/workspace-blocks/layout.js"
import { valueFormatSchema } from "../../../shared/schemas/workspace-blocks/value-format.js"
import { z } from "zod"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"

const targetId = chartSchema.shape.id
const chartAspects = ["time", "series", "appearance", "analysis", "links"] as const
export function isChartAspect(aspect: string): aspect is (typeof chartAspects)[number] {
    return chartAspects.some((key) => key === aspect)
}
const view = {
    targetId,
    chartType: chartSchema.shape.chartType,
    title: chartSchema.shape.title.optional(),
}
const position = z.enum(["before", "after", "start", "end"]).optional()

const displayAction = z.strictObject({
    kind: z.literal("displayRule"),
    targetId,
    field: targetId,
    operation: z.enum(["add", "replace", "remove"]),
    ruleRef: z.string().min(1).max(64).optional(),
    conditions: z.array(z.strictObject({
        operator: z.enum(["eq", "startsWith", "endsWith", "contains", "emailDomain", "isEmpty"]),
        value: z.string().min(1).max(512).optional(),
        ignoreCase: z.boolean().optional(),
    })).min(1).max(8).optional(),
    join: z.enum(["all", "any"]).optional(),
    result: z.string().min(1).max(512).optional(),
})

const action = z.discriminatedUnion("kind", [
    displayAction,
    z.strictObject({ kind: z.literal("clarify"), question: z.string().trim().min(1).max(320) }),
    z.strictObject({ kind: z.literal("unsupported"), reason: z.string().trim().min(1).max(320) }),
    z.strictObject({ kind: z.literal("rename"), targetId, title: chartSchema.shape.title.trim().min(1) }),
    z.strictObject({ kind: z.literal("resize"), targetId, width: workspaceWidthSchema.or(z.literal("auto")) }),
    z.strictObject({ kind: z.literal("place"), targetId, position: position.unwrap(), anchorId: targetId.optional() }),
    z.strictObject({
        kind: z.literal("formatField"), targetId,
        role: z.enum(["value", "x", "column", "series"]), field: targetId.optional(), display: valueFormatSchema,
    }),
    z.strictObject({ kind: z.literal("columnWidth"), targetId, field: targetId, width: z.int().min(64).max(800) }),
    z.strictObject({
        kind: z.literal("labelFields"),
        scope: z.enum(["statistics", "charts", "metrics", "selected"]),
        targetIds: z.array(targetId).min(1).max(64).optional().describe("仅 scope 为 selected 时提供，列出所有选定的图表或指标卡。"),
        language: z.enum(["zh", "custom"]),
    }),
    z.strictObject({ kind: z.literal("addView"), ...view, position }),
    z.strictObject({ kind: z.literal("changeView"), ...view }),
    z.strictObject({
        kind: z.literal("add"), count: z.int().min(1).max(32).optional(),
        outputs: z.array(z.enum(["table", "metric", "count", "detail", "chart", ...chartSchema.shape.chartType.options])).min(1).max(32),
    }),
    z.strictObject({
        kind: z.literal("subview"), targetId, mode: z.enum(["drawer", "dialog"]).optional(),
        fields: z.union([z.literal("all"), querySchema.shape.fields]).optional(),
        title: chartSchema.shape.title.optional(), remove: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.literal("addRowDetail"), targetId, linkFromId: targetId.optional(), title: chartSchema.shape.title.optional() }),
    z.strictObject({ kind: z.literal("copy"), targetId }),
    z.strictObject({ kind: z.literal("workspace"), aspect: z.enum(["title", "description"]) }),
    z.strictObject({
        kind: z.literal("update"), targetId,
        effect: z.enum(["style", "dictionary"]).optional(),
        aspect: z.enum(["query", "recordView", "form", "pageFilters", "columns", "presentation", "binding", "countFilters", "controls", "appendFields",
            ...chartAspects]),
    }),
    z.strictObject({ kind: z.literal("removeAction"), targetId, actionId: actionParamsSchema.shape.actionId }),
    z.strictObject({ kind: z.literal("remove"), targetId }),
    z.strictObject({ kind: z.literal("move"), targetId }),
    z.strictObject({ kind: z.literal("layout"), targetIds: z.array(targetId).min(1).max(64).optional() }),
    z.strictObject({ kind: z.literal("other") }),
])
export const editPlanSchema = z.strictObject({
    actions: z.array(action).min(1).max(16),
}).refine(({ actions }) => actions.length === 1 || actions.every(({ kind }) => kind !== "other"))
export type EditPlan = z.infer<typeof editPlanSchema>
