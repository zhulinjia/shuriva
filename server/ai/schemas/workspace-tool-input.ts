import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { rangeKey } from "../../../shared/calendar-days.js"
import { periodSchema, timeRangeSchema } from "../../../shared/schemas/time-range.js"
import { proposalColumnsSchema } from "../../../shared/schemas/workspace-blocks/table.js"
import { querySchema } from "../../../shared/schemas/workspace.js"

export const listDatasetsInputSchema = z
    .object({
        sourceId: uuidSchema.optional().describe("可选。仅列出该已选来源的表和视图。"),
        search: z.string().trim().max(120).optional().describe("可选。按数据集名称或业务说明搜索。"),
        cursor: z.number().int().min(0).max(5_000).optional().describe("可选。使用工具上次返回的 nextCursor。"),
    })
    .strict()

export const describeDatasetInputSchema = z
    .object({
        sourceId: uuidSchema.describe("目标数据集所属的已选来源 ID。"),
        tableName: z.string().min(1).max(255).describe("目标表或视图的准确名称。"),
        relationCursor: z.number().int().min(0).optional().describe("按 nextRelationCursor 分页读取关系。"),
        cursor: z.number().int().min(0).max(10_000).optional().describe("可选。使用工具上次返回的 nextCursor 读取后续字段。"),
    })
    .strict()

// Provider-side input may omit parameters that the current turn uniquely binds.
// The executable schema above still requires a concrete source and table.
export function datasetParameters(schema: z.ZodObject, defaults: { sourceId?: string; tableName?: string } = {}) {
    if (!defaults.sourceId) return schema
    const { sourceId, tableName } = describeDatasetInputSchema.shape
    return z.strictObject({
        ...schema.shape, sourceId: sourceId.optional(),
        tableName: defaults.tableName ? tableName.optional() : tableName,
    })
}

export const ruleLookupSchema = describeDatasetInputSchema.pick({ sourceId: true, tableName: true, cursor: true }).extend({
    field: z.string().min(1).max(255).optional(),
})
export { ruleProposalInputSchema as ruleProposalSchema } from "../../../shared/schemas/source-semantics.js"

export const listCapabilitiesInputSchema = z
    .object({
        sourceId: uuidSchema.optional().describe("限定当前已选的数据源。"),
        category: z.enum(["query", "component", "interaction", "action", "edit"]).optional().describe("可选。只查看查询、组件、交互、编辑或操作的一类能力。"),
    })
    .strict()

export const workspaceDescriptionSchema = z.strictObject({})
export const listApiActionsInputSchema = z.strictObject({
    sourceId: uuidSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    cursor: z.int().nonnegative().max(10000).default(0),
})
const queryControlSchema = z.strictObject({
    field: querySchema.shape.fields.element,
    operator: z.enum(["eq", "contains", "range"]),
    label: z.string().trim().min(1).max(120).optional(),
})

const independent = z.literal(true).optional().describe("已读取当前工作台后，仅用户要另开独立查询时填 true。增改当前页面用 operations。")

export const proposeSqlSchema = z.strictObject({
    sourceId: uuidSchema, sql: z.string().trim().min(1).max(8192), title: z.string().trim().min(1).max(120).optional(),
})

export const queryDatasetInputSchema = describeDatasetInputSchema.pick({ sourceId: true, tableName: true }).extend({
    independent,
    mode: z.enum(["rows", "count"]).describe("rows 查询列表，count 统计全部匹配记录或分组笔数。"),
    title: z.string().trim().min(1).max(120).optional(),
    fields: querySchema.shape.fields.optional().describe("仅 rows，按顺序列出展示字段。已用 columns 列明全部字段时可省略。"),
    columns: proposalColumnsSchema.optional().describe("仅 rows，配置输出字段的表头、列布局或格式。省略 fields 时按这里的列顺序输出。"),
    distinct: querySchema.shape.distinct,
    filters: querySchema.shape.filters,
    groupBy: querySchema.shape.groupBy.describe("仅 count 按字段分组时填写，省略即统计全部匹配行。"),
    timeBucket: querySchema.shape.timeBucket.unwrap().omit({ as: true }).optional()
        .describe("仅 count 按时间分组。field 为时间列，可另在 groupBy 指定其他维度。用户未指定粒度时省略 unit，由同字段 period 自动确定。"),
    period: periodSchema.optional().describe("单个时段。列表、总数及分组统计均可用。"),
    periods: z.strictObject({
        field: periodSchema.shape.field,
        ranges: z.array(timeRangeSchema).min(1).max(40).refine(items => new Set(items.map(rangeKey)).size === items.length),
    }).optional().describe("仅非分组 count。按给定顺序分别计数，每段一张卡。与 period 互斥。"),
    orderBy: querySchema.shape.orderBy,
    limit: querySchema.shape.limit,
    controls: z.array(queryControlSchema).max(8).optional().describe("仅 rows，用户在查看表格时自行填写的筛选条件。"),
    includeCount: z.boolean().optional().describe("仅 rows。表格已自带总条数，仅当用户明确要求另外增加总数卡片才设 true。此时 controls 为两个组件的页面筛选。"),
}).refine(({ mode, fields, columns, groupBy, timeBucket, distinct, includeCount, controls, orderBy, periods }) =>
    mode === "rows"
        ? !groupBy && !timeBucket && !periods && !(distinct && includeCount)
        : !fields && !columns && !distinct && !controls?.length && !includeCount && (groupBy || timeBucket ? !periods : !orderBy))
    .refine(({ period, periods }) => !period || !periods)
    .refine(({ mode, fields }) => mode !== "rows" || !!fields, { path: ["fields"] })

export const chartReferenceSchema = chartSchema.pick({
    type: true, id: true, queryId: true, xField: true, yField: true, time: true, series: true, splitBy: true, appearance: true, analysis: true,
}).strip()

export const proposalSchema = z.strictObject({
    independent,
    mode: z.enum(["create", "replace", "operations", "count"]),
    candidate: z.looseObject({}),
    presentation: z.literal("live").optional().describe("用户明确要看实际数据或继续修改查询结果时填写 live。普通布局草稿省略。"),
})
export type Proposal = z.infer<typeof proposalSchema>
