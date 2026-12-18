import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"
import { chartSchema } from "../../../shared/schemas/workspace-blocks/chart.js"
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

export const ruleLookupSchema = describeDatasetInputSchema.pick({ sourceId: true, tableName: true, cursor: true }).extend({
    field: z.string().min(1).max(255).optional(),
})
export const ruleProposalSchema = ruleLookupSchema.omit({ cursor: true }).extend({
    label: z.string().trim().min(1).max(100), description: z.string().trim().min(1).max(600),
})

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
    fields: querySchema.shape.fields.optional().describe("仅 rows 必填，按顺序列出展示字段。"),
    columns: proposalColumnsSchema.optional().describe("仅 rows，配置输出字段的表头、列布局或格式，不能代替 fields。"),
    distinct: querySchema.shape.distinct,
    filters: querySchema.shape.filters,
    groupBy: querySchema.shape.groupBy.describe("仅 count 按字段分组时填写，省略即统计全部匹配行。"),
    orderBy: querySchema.shape.orderBy,
    limit: querySchema.shape.limit,
    controls: z.array(queryControlSchema).max(8).optional().describe("仅 rows，用户在查看表格时自行填写的筛选条件。"),
    includeCount: z.boolean().optional().describe("仅 rows，是否同时展示记录总数。显式提供的 controls 将用作两个组件的页面筛选。"),
}).refine(({ mode, fields, columns, groupBy, distinct, includeCount, controls, orderBy }) =>
    mode === "rows"
        ? !!fields && !groupBy && !(distinct && includeCount)
        : !fields && !columns && !distinct && !controls?.length && !includeCount && (!!groupBy || !orderBy))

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
