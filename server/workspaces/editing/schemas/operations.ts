import { kpiSchema, sectionsSchema } from "../../../../shared/schemas/workspace-blocks/statistics.js"
import { columnFormatSchema } from "../../../../shared/schemas/workspace-blocks/value-format.js"
import { layoutShape, workspaceWidthSchema } from "../../../../shared/schemas/workspace-blocks/layout.js"
import { z } from "zod"
import { recordEditSchema } from "./record-edit.js"
import { installedCountDisplaySchema } from "../../../../shared/schemas/count-display.js"
import {
    chartAnalysisSchema, chartAppearanceSchema, chartSchema, chartSeriesSchema, chartTimeSchema,
} from "../../../../shared/schemas/workspace-blocks/chart.js"
import { countSchema, makeCountBlockSchema } from "../../../../shared/schemas/workspace-blocks/count.js"
import { interactiveDetail } from "../../../../shared/schemas/workspace-blocks/detail.js"
import { metricSchema } from "../../../../shared/schemas/workspace-blocks/metric.js"
import { proposalTable, proposalColumnsSchema } from "../../../../shared/schemas/workspace-blocks/table.js"
import {
    querySchema, interactiveDocument, WORKSPACE_QUERY_FILTER_LIMIT,
} from "../../../../shared/schemas/workspace.js"

const title = interactiveDocument.shape.title
const id = querySchema.shape.id
const beforeId = id.optional().describe("插入到该组件之前。省略时放在末尾。")

// Row relationships, saved views and action bindings require their own authorization path.
const addedComponent = z.discriminatedUnion("type", [
    proposalTable.omit({ rowsFrom: true }), metricSchema.extend({ ...layoutShape, kpi: kpiSchema.optional() }), chartSchema.extend(layoutShape),
    makeCountBlockSchema(installedCountDisplaySchema).extend({ ...layoutShape, kpi: kpiSchema.optional() }),
    interactiveDetail.extend({ ...layoutShape, sections: sectionsSchema.optional() }),
])
const seriesPatch = chartSeriesSchema.extend({ mark: chartSeriesSchema.shape.mark.nullable() })
const analysisOptions = chartAnalysisSchema.shape
const analysisPatch = z.strictObject({
    comparison: analysisOptions.comparison.nullable(), cumulative: analysisOptions.cumulative.nullable(),
    movingAverage: analysisOptions.movingAverage.nullable(), summary: analysisOptions.summary.nullable(),
    top: analysisOptions.top.nullable(), share: analysisOptions.share.nullable(), target: analysisOptions.target.nullable(),
    warning: analysisOptions.warning.nullable(), anomaly: analysisOptions.anomaly.nullable(),
}).refine((patch) => Object.values(patch).some((value) => value !== undefined))
const appearanceOptions = chartAppearanceSchema.shape
const appearancePatch = z.strictObject({
    legend: appearanceOptions.legend.nullable(), grid: appearanceOptions.grid.nullable(), labels: appearanceOptions.labels.nullable(),
    smooth: appearanceOptions.smooth.nullable(), height: appearanceOptions.height.nullable(), palette: appearanceOptions.palette.nullable(),
    unit: appearanceOptions.unit.nullable(), xTitle: appearanceOptions.xTitle.nullable(), yTitle: appearanceOptions.yTitle.nullable(),
}).refine((patch) => Object.values(patch).some((value) => value !== undefined))
const changes = z.strictObject({
    columns: proposalColumnsSchema.nullish().describe("同批有 query.replace 时传新输出列的完整展示列表，null 清除原列设置。其余编辑按列合并。"),
    controls: proposalTable.shape.controls.nullable().describe("表格筛选控件的最终列表，空数组或 null 清除。"),
    filters: countSchema.shape.filters.nullable(),
    period: countSchema.shape.period.nullable(),
    kpi: kpiSchema.nullish(),
    sections: sectionsSchema.nullish(),
    recordView: proposalTable.shape.recordView.nullable(),
    recordEdit: recordEditSchema.optional(),
    form: proposalTable.shape.form.nullable(),
    panel: layoutShape.panel.nullable(),
    pageFilters: layoutShape.pageFilters.nullable(),
    title: title.optional(),
    valueFormat: chartSchema.shape.valueFormat,
    xFormat: chartSchema.shape.xFormat,
    fieldLabels: chartSchema.shape.fieldLabels.describe("按字段合并，未列出的显示名保留。"),
    field: metricSchema.shape.field.optional(),
    chartType: chartSchema.shape.chartType.optional(),
    xField: chartSchema.shape.xField.optional(),
    yField: chartSchema.shape.yField.optional(),
    series: z.array(seriesPatch).max(7).nullish().describe("额外系列最终列表。继承未改选项，mark 为 null 恢复默认图形，空数组或 null 清除列表。"),
    splitBy: chartSchema.shape.splitBy.nullable().describe("按分组维度拆分主指标，null 清除。"),
    appearance: appearancePatch.nullish().describe("图表外观按选项合并。单项为 null 恢复该项默认值，整体为 null 清除全部外观设置。"),
    analysis: analysisPatch.nullish().describe("分析按选项合并。目标与预警值须由用户明确指定。单项为 null 清除该项，整体为 null 清除全部分析。"),
    time: chartTimeSchema.extend({ range: chartTimeSchema.shape.range.nullable(), unit: chartTimeSchema.shape.unit.nullable() }).refine((patch) => Object.values(patch).some((value) => value !== undefined))
        .optional().describe("仅提交变化的选项。range 传 null 清除区间限制，unit 传 null 恢复自动粒度。"),
}).refine((patch) => Object.values(patch).some((value) => value !== undefined), "请提供需要修改的展示属性。")

const structure = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("query.add"), query: querySchema }),
    z.strictObject({ type: z.literal("query.replace"), query: querySchema }),
    z.strictObject({ type: z.literal("component.add"), component: addedComponent, beforeId }),
    z.strictObject({ type: z.literal("column.format"), componentId: id, field: id, display: columnFormatSchema }),
    z.strictObject({ type: z.literal("column.width"), componentId: id, field: id, width: z.int().min(64).max(800) }),
    z.strictObject({ type: z.literal("component.update"), componentId: id, changes }),
    z.strictObject({ type: z.literal("component.remove"), componentId: id }),
    z.strictObject({ type: z.literal("layout.update"), componentId: id, width: workspaceWidthSchema.or(z.literal("auto")) }),
    z.strictObject({ type: z.literal("component.move"), componentId: id, beforeId }),
])
const operation = z.discriminatedUnion("type", [
    ...structure.options,
    z.strictObject({ type: z.literal("workspace.rename"), title }),
    z.strictObject({ type: z.literal("component.rename"), componentId: id, title }),
    z.strictObject({
        type: z.literal("table.columns"), componentId: id, columns: proposalColumnsSchema,
        clearDictionaryColors: z.literal(true).optional().describe("只清除所列字段已有字典的颜色，保留原值和译名。每列填 field 和 format=dictionary。"),
    }),

])

export const workspaceOperationsSchema = z.strictObject({
    placement: z.enum(["start", "end"]).optional().describe("新增组件放在原内容上方或下方。完整编辑可以复用原查询。受限追加时只能引用本批查询。"),
    operations: z.array(operation).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT),
})
// Only for server-side replay of up to 40 checked groups. Each submission
// still uses workspaceOperationsSchema and its ordinary operation bound.
export const MAX_REPLAY_OPERATIONS = 40 * WORKSPACE_QUERY_FILTER_LIMIT
export const replayOperationsSchema = workspaceOperationsSchema.extend({
    operations: z.array(operation).min(1).max(MAX_REPLAY_OPERATIONS),
})
export type WorkspaceOperation = z.infer<typeof operation>
type ColumnEdit = Extract<WorkspaceOperation, { type: "table.columns" }>
export type StructureOperation = z.infer<typeof structure> | ColumnEdit

export function isStructureOperation(item: WorkspaceOperation): item is StructureOperation {
    if (item.type === "table.columns") return true
    return structure.options.some((option) => option.shape.type.value === item.type)
}
