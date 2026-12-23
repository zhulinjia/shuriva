import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
import { componentTitle } from "../../../shared/schemas/workspace-blocks/common.js"
import { rangeKey, rangeLabel } from "../../../shared/calendar-days.js"
import { periodSchema, timeRangeSchema, type TimeRange } from "../../../shared/schemas/time-range.js"
import { proposalColumnsSchema } from "../../../shared/schemas/workspace-blocks/table.js"
import { querySchema } from "../../../shared/schemas/workspace.js"
import { queryControlSchema } from "./control-intent.js"
import { fieldAggregateSchema } from "../../../shared/schemas/workspace-query.js"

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

export const replanSchema = z.strictObject({})
export const workspaceDescriptionSchema = z.strictObject({})
export const listApiActionsInputSchema = z.strictObject({
    sourceId: uuidSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    cursor: z.int().nonnegative().max(10000).default(0),
})

const independent = z.literal(true).optional().describe("已读取当前工作台后，仅用户要另开独立查询时填 true。增改当前页面用 operations。")

const continuation = z.enum(["new", "resume", "supplement"]).optional().describe("按本轮上下文声明新任务、继续或补充。")

export const validateSqlSchema = z.strictObject({
    sourceId: uuidSchema, sql: z.string().trim().min(1).max(8192), title: z.string().trim().min(1).max(120).optional(),
})
export const proposeSqlSchema = validateSqlSchema.extend({ continuation })

export function periodTitle(title: string | undefined, range: TimeRange, index: number) {
    const label = range.type === "fixed" ? "指定时段 " + (index + 1) : rangeLabel(range)
    return title ? title + " · " + label : label
}

export const queryDatasetInputSchema = describeDatasetInputSchema.pick({ sourceId: true, tableName: true }).extend({
    independent,
    continuation,
    mode: z.enum(["rows", "count", "aggregate"]).describe("rows 列表，count 记录笔数，aggregate 按 measure 统计。"),
    measure: fieldAggregateSchema.omit({ as: true }).optional(),
    chart: chartSchema.shape.chartType.optional().describe("单维分组的图形类型，省略则显示表格。"),
    title: z.string().trim().min(1).max(120).optional(),
    fields: querySchema.shape.fields.optional().describe("仅 rows，按顺序列出展示字段。已用 columns 列明全部字段时可省略。"),
    columns: proposalColumnsSchema.optional().describe("仅 rows，配置输出字段的表头、列布局或格式。省略 fields 时按这里的列顺序输出。"),
    distinct: querySchema.shape.distinct,
    filters: querySchema.shape.filters,
    groupBy: querySchema.shape.groupBy.describe("按字段分组时填写，省略即统计全部匹配行。"),
    timeBucket: querySchema.shape.timeBucket.unwrap().omit({ as: true }).optional()
        .describe("按时间分组。field 为时间列，可另在 groupBy 指定其他维度。用户未指定粒度时省略 unit，由同字段 period 自动确定。"),
    period: periodSchema.optional().describe("单个时段。列表、总数及分组统计均可用。"),
    periods: z.strictObject({
        field: periodSchema.shape.field,
        ranges: z.array(timeRangeSchema).min(1).max(40).refine(items => new Set(items.map(rangeKey)).size === items.length),
    }).optional().describe("非分组统计。按给定顺序分别计数，每段一张卡。与 period 互斥。"),
    orderBy: z.union([querySchema.shape.orderBy.unwrap(),
        z.strictObject({ target: z.literal("measure"), direction: z.enum(["asc", "desc"]) }),
    ]).optional().describe("按维度指定 field，按聚合结果指定 target=measure，无需猜测别名。"),
    limit: querySchema.shape.limit,
    controls: z.array(queryControlSchema).max(8).optional().describe("仅 rows，用户在查看表格时自行填写的筛选条件。"),
    includeCount: z.boolean().optional().describe("仅 rows。表格已自带总条数，仅当用户明确要求另外增加总数卡片才设 true。此时 controls 为两个组件的页面筛选。"),
}).refine(({ mode, measure }) => (mode === "aggregate") === !!measure, { path: ["measure"] })
    .refine(({ groupBy, timeBucket }) => !timeBucket || !groupBy?.includes(timeBucket.field), { path: ["groupBy"] })
    .refine(({ chart, groupBy, timeBucket }) =>
        !chart || (groupBy?.length ?? 0) + Number(!!timeBucket) === 1, { path: ["chart"] })
    .refine(({ mode, fields, columns, groupBy, timeBucket, distinct, includeCount, controls, orderBy, periods }) =>
    mode === "rows"
        ? !groupBy && !timeBucket && !periods && !(distinct && includeCount)
        : !fields && !columns && !distinct && !controls?.length && !includeCount && (groupBy || timeBucket ? !periods : !orderBy),
    { path: ["mode"] })
    .refine(({ title, periods }) => !periods || periods.ranges.every((range, i) =>
        componentTitle.safeParse(periodTitle(title, range, i)).success), { path: ["title"] })
    .refine(({ period, periods }) => !period || !periods, { path: ["periods"] })
    .refine(({ mode, fields }) => mode !== "rows" || !!fields, { path: ["fields"] })

// Narrow the provider's task description without weakening the executable contract.
export function taskParameters(outputs: readonly string[] | undefined) {
    const kind = outputs?.[0]
    if ((kind !== "count" && kind !== "metric") || !outputs?.every(t => t === kind)) return queryDatasetInputSchema
    const { mode, measure, filters, title, sourceId, tableName, period, periods } = queryDatasetInputSchema.shape
    return z.strictObject({
        sourceId, tableName, title, filters, mode: mode.extract([kind === "count" ? "count" : "aggregate"]),
        ...(kind === "metric" && { measure: measure.unwrap() }),
        period, periods,
        continuation,
    })
}

export const chartReferenceSchema = chartSchema.pick({
    type: true, id: true, queryId: true, xField: true, yField: true, time: true, series: true, splitBy: true, appearance: true, analysis: true,
}).strip()

export const proposalSchema = z.strictObject({
    independent,
    continuation,
    mode: z.enum(["create", "replace", "operations", "count"]),
    candidate: z.looseObject({}),
    presentation: z.literal("live").optional().describe("用户明确要看实际数据或继续修改查询结果时填写 live。普通布局草稿省略。"),
})
export type Proposal = z.infer<typeof proposalSchema>
