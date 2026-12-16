import { z } from "zod"
import { uuidSchema } from "./identifiers.js"
import { identifier, orderBySchema, tableQueryParamsSchema, WORKSPACE_QUERY_FIELD_LIMIT, WORKSPACE_QUERY_FILTER_LIMIT, WORKSPACE_QUERY_ROW_LIMIT } from "./table-query.js"

export { identifier, WORKSPACE_QUERY_FILTER_LIMIT, WORKSPACE_QUERY_ROW_LIMIT }

// These are descriptions interpreted by the application, never executable code.
const scalar = z.union([z.string().max(4000), z.number().finite(), z.boolean(), z.null()])
export const queryOperation = { id: "data.query", version: 1 } as const
export const WORKSPACE_QUERY_OFFSET_LIMIT = 1_000_000
const offsetSchema = z.number().int().min(0).max(WORKSPACE_QUERY_OFFSET_LIMIT)
export const workspaceFilterOperators = ["eq", "ne", "gt", "gte", "lt", "lte", "contains"] as const

export const filterSchema = z
    .object({
        field: identifier,
        operator: z.enum(workspaceFilterOperators),
        value: scalar,
    })
    .strict()

export const fixedFiltersSchema = z.array(filterSchema).max(WORKSPACE_QUERY_FILTER_LIMIT)
export const workspaceAggregateFunctions = ["sum", "avg", "count", "countDistinct", "min", "max"] as const
const aggregateSchema = z.strictObject({
    fn: z.enum(workspaceAggregateFunctions),
    field: identifier.describe("源字段或已确认的关联字段别名。count 统计非空值数量，countDistinct 统计该字段去重后的非空值数量。"),
    as: identifier,
})

export const querySchema = z
    .object({
        id: identifier,
        datasourceId: uuidSchema,
        operation: z.strictObject({ id: z.literal(queryOperation.id), version: z.literal(queryOperation.version) }).optional(),
        table: identifier,
        sql: z.string().trim().min(1).max(8192).optional().describe("高级只读 SQL。table 指首个物理表，fields 与 SELECT 输出别名及顺序一致。"),
        fields: z.array(identifier).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT).describe("最终输出列，聚合查询列出全部分组维度及聚合别名。"),
        distinct: z.boolean().optional().describe("对普通查询的输出列组合去重，再排序和分页。"),
        groupBy: z.array(identifier).min(1).max(16).optional(),
        aggregates: z.array(aggregateSchema).min(1).max(16).optional(),
        having: fixedFiltersSchema.optional().describe("聚合筛选，field 使用聚合别名。"),
        timeBucket: z.strictObject({ field: identifier, as: identifier, unit: z.literal("day") }).optional(),
        lookup: z.strictObject({
            relationId: uuidSchema,
            fields: z.array(z.strictObject({ field: identifier, as: identifier })).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT),
        }).optional().describe("沿同源已确认的多对一关系带出字段，引用 describe_dataset 提供的关系 ID，as 是唯一别名。"),
        filters: fixedFiltersSchema.default([]),
        orderBy: orderBySchema.optional(),
        limit: z.number().int().min(1).max(WORKSPACE_QUERY_ROW_LIMIT).default(50),
        offset: offsetSchema.default(0),
    })
    .strict()
    .refine(q => !q.sql || !(q.lookup || q.timeBucket || q.groupBy || q.distinct || q.aggregates || q.having), {
        path: ["sql"], message: "高级 SQL 的分组、去重及关联请写在查询中。",
    })
export type WorkspaceQuery = z.infer<typeof querySchema>

export function isPlainRowsQuery(query: WorkspaceQuery) {
    return !(query.sql || query.distinct || query.lookup || query.aggregates || query.groupBy || query.having || query.timeBucket)
}

export const WORKSPACE_ROW_KEY_MAX_LENGTH = 65_536
// SQLite can store a blob even in a TEXT column. Its display label and lossy strings
// cannot safely identify a row, including a literal key with that same label.
export function isSelectableRowKey(value: unknown): value is string | number {
    if (typeof value === "number") return Number.isSafeInteger(value)
    return typeof value === "string" && value.length <= WORKSPACE_ROW_KEY_MAX_LENGTH &&
        !/[\0\uFFFD\p{Surrogate}]/u.test(value) && !/^\[二进制 · \d+ 字节\]$/.test(value)
}

export function isSelectableParentKey(value: unknown): value is string | number {
    return value !== "" && isSelectableRowKey(value)
}

export const workspaceRowKeySchema = z.union([z.string().max(WORKSPACE_ROW_KEY_MAX_LENGTH), z.number().finite()])
    .refine(isSelectableRowKey, "记录主键无法无损识别。")
const rangeBoundSchema = z.union([z.string().max(4000), z.number().finite()])
const runtimeValueSchema = z.union([
    rangeBoundSchema,
    z.boolean(),
    z.object({ from: rangeBoundSchema.optional(), to: rangeBoundSchema.optional() }).strict(),
])

// Only the bound chart can override its grouping. No field names or expressions come from the request.
export const chartTimeUnits = ["hour", "day", "week", "month", "quarter", "year"] as const
export type ChartTimeUnit = typeof chartTimeUnits[number]
const chartDate = z.iso.date().refine((value) => !value.startsWith("0000-"))
export const chartQueryParamsSchema = z.strictObject({
    from: chartDate.optional(),
    to: chartDate.optional(),
    unit: z.enum(chartTimeUnits).optional(),
}).refine(({ from, to, unit }) => from === undefined && to === undefined
    ? unit !== undefined
    : from !== undefined && to !== undefined && from <= to, "请指定时间粒度或完整、有效的日期区间。")
export type ChartQueryParams = z.infer<typeof chartQueryParamsSchema>

export const chartLinkParamsSchema = z.strictObject({
    controls: z.record(identifier, runtimeValueSchema).optional(),
    componentId: identifier,
    value: z.union([z.string().max(4000), z.number().finite(), z.boolean()]).refine((value) =>
        typeof value === "boolean" || (typeof value === "number" && !Number.isInteger(value)) || isSelectableRowKey(value),
    "图表分组值无法无损识别。"),
    chart: chartQueryParamsSchema.optional(),
})
export type ChartLinkParams = z.infer<typeof chartLinkParamsSchema>

export const workspaceRuntimeParamsSchema = z
    .object({
        table: tableQueryParamsSchema.optional(),
        chart: chartQueryParamsSchema.optional(),
        link: chartLinkParamsSchema.optional(),
        controls: z.record(identifier, runtimeValueSchema).optional(),
        offset: offsetSchema.optional(),
        orderBy: orderBySchema.optional(),
        rowKey: workspaceRowKeySchema.optional(),
        parent: z.strictObject({
            link: chartLinkParamsSchema.optional(),
            key: workspaceRowKeySchema,
            controls: z.record(identifier, runtimeValueSchema).optional(),
        }).optional(),
        search: z.strictObject({ field: identifier, value: z.string().min(1).max(4000) }).optional(),
    })
    .strict()
export type WorkspaceRuntimeParams = z.infer<typeof workspaceRuntimeParamsSchema>
