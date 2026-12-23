import { chartTimeUnits, isClockClip, isClockUnit } from "../time-grain.js"
import { usesClock } from "../calendar-days.js"
import { anchorSchema, comparisonModeSchema, clockClipSchema, dateClipSchema, timeRangeSchema } from "./time-range.js"
import { apiBindingSchema } from "./api-source.js"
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
        operator: z.enum(workspaceFilterOperators).describe("完整值匹配用 eq。仅明确要求匹配部分文本时用 contains，不可放宽精确查询。"),
        value: scalar,
    })
    .strict()

export const fixedFiltersSchema = z.array(filterSchema).max(WORKSPACE_QUERY_FILTER_LIMIT)
export const workspaceAggregateFunctions = ["sum", "avg", "count", "countDistinct", "min", "max"] as const
export const fieldAggregateSchema = z.strictObject({
    fn: z.enum(workspaceAggregateFunctions),
    field: identifier.describe("源字段或已确认的关联字段别名。count 统计非空值数量，countDistinct 统计该字段去重后的非空值数量。"),
    as: identifier,
})
const aggregateSchema = z.discriminatedUnion("fn", [
    fieldAggregateSchema,
    z.strictObject({
        fn: z.literal("countRows").describe("统计行数，包含字段为空的行。"),
        field: z.literal("*"),
        as: identifier,
    }),
])

export function isAdditiveAggregate(fn: z.infer<typeof aggregateSchema>["fn"] | undefined) {
    return fn === "sum" || fn === "count" || fn === "countRows"
}

const storedQuerySchema = z
    .object({
        id: identifier,
        datasourceId: uuidSchema,
        operation: z.strictObject({ id: z.literal(queryOperation.id), version: z.literal(queryOperation.version) }).optional(),
        table: identifier.describe("数据集标识。数据库取表名，API 取已核实的操作 ID。"),
        metricId: uuidSchema.optional().describe("复用已确认的业务指标时，填写 metricId 及对应聚合，别名 metricValue。按日使用已确认的时间字段和 metricDay 别名。固定条件由服务端应用，无需填入。"),
        api: apiBindingSchema.optional().describe("API 数据集必须携带当前操作修订。仅选择输出字段，参数由运行时输入。"),
        sql: z.string().trim().min(1).max(8192).optional().describe("高级只读 SQL。table 指首个物理表，fields 与 SELECT 输出别名及顺序一致。"),
        fields: z.array(identifier).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT).describe("最终输出列，聚合查询列出全部分组维度及聚合别名。"),
        distinct: z.boolean().optional().describe("对普通查询的输出列组合去重，再排序和分页。"),
        groupBy: z.array(identifier).min(1).max(16).optional(),
        aggregates: z.array(aggregateSchema).min(1).max(16).optional(),
        having: fixedFiltersSchema.optional().describe("聚合筛选，field 使用聚合别名。"),
        timeBucket: z.strictObject({ field: identifier, as: identifier, unit: z.enum(chartTimeUnits).optional() }).optional()
            .describe("按时间聚合，field 为原列，as 为分组输出名，groupBy、fields、排序和横轴均引用 as。省略 unit 时按同字段时段自适应，无时段则按日。图表用组件 time 设置范围与粒度。"),
        lookup: z.strictObject({
            relationId: uuidSchema,
            fields: z.array(z.strictObject({ field: identifier, as: identifier })).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT),
        }).optional().describe("沿同源已确认的多对一关系带出字段，引用本轮已核实的关系 ID，as 是唯一别名。"),
        filters: fixedFiltersSchema.default([]),
        orderBy: orderBySchema.optional(),
        limit: z.number().int().min(1).max(WORKSPACE_QUERY_ROW_LIMIT).default(50),
        offset: offsetSchema.default(0),
    })
    .strict()

// Keep the persisted shape and tool input descriptions stable. Separate the three executable
// forms at the domain boundary so HTTP projections cannot inherit relational operations.
export type WorkspaceQuery = z.infer<typeof storedQuerySchema>
type Projection = Pick<WorkspaceQuery, "id" | "datasourceId" | "table" | "fields" | "limit">
export type ApiQuery = Projection & { api: NonNullable<WorkspaceQuery["api"]> }
export type SqlQuery = Projection & Pick<WorkspaceQuery, "filters" | "orderBy" | "offset"> & { sql: string }
export type StructuredQuery = Omit<WorkspaceQuery, "api" | "sql">
export type QueryModel =
    | { kind: "api"; query: ApiQuery }
    | { kind: "sql"; query: SqlQuery }
    | { kind: "structured"; query: StructuredQuery }

function hasStructuredOptions(q: WorkspaceQuery) {
    return !!(q.metricId || q.lookup || q.timeBucket || q.groupBy || q.distinct || q.aggregates || q.having)
}

export function queryModel(query: WorkspaceQuery): QueryModel | { kind: "invalid"; path: string[]; message: string } {
    const { api, sql, id, datasourceId, table, fields, limit, filters, orderBy, offset } = query
    if (api) {
        if (sql || hasStructuredOptions(query) || filters.length || orderBy || offset) {
            return { kind: "invalid", path: [], message: "API 只允许已声明的参数和输出字段。" }
        }
        return { kind: "api", query: { id, datasourceId, table, fields, limit, api } }
    }
    if (sql) {
        if (hasStructuredOptions(query)) {
            return { kind: "invalid", path: ["sql"], message: "高级 SQL 的分组、去重及关联请写在查询中。" }
        }
        return { kind: "sql", query: { id, datasourceId, table, fields, limit, filters, orderBy, offset, sql } }
    }
    return { kind: "structured", query }
}

export const querySchema = storedQuerySchema.superRefine((query, context) => {
    const model = queryModel(query)
    if (model.kind === "invalid") context.addIssue({ code: "custom", path: model.path, message: model.message })
})

export function isPlainRowsQuery(query: WorkspaceQuery) {
    return !query.api && !query.sql && !hasStructuredOptions(query)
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
export { chartTimeUnits, type ChartTimeUnit } from "../time-grain.js"
export const chartQueryParamsSchema = z.strictObject({
    range: timeRangeSchema.optional(),
    unit: z.enum(chartTimeUnits).optional(),
    anchor: anchorSchema.optional(),
    clip: z.union([dateClipSchema, clockClipSchema]).optional(),
    targetPoints: z.int().min(8).max(120).optional(),
    compare: comparisonModeSchema.optional(),
}).refine(({ range, unit }) => !!range || !!unit, "请指定时间粒度或有效区间。")
    .refine(({ range, unit, targetPoints }) => targetPoints === undefined || !!range && !unit, "仅自动粒度接受目标点数。")
    .refine(({ range, unit, anchor, clip, compare }) => {
        if (!range) return anchor === undefined && !clip && !compare
        const clockClip = isClockClip(clip)
        const precise = usesClock(range)
        if (clip && !clockClip && !precise) return false
        if (anchor === undefined) return (!compare && !clip) || (clockClip && range.type === "fixed")
        return precise || clockClip || !unit || isClockUnit(unit) || !!compare
    }, "请使用原图时段、粒度和基准时刻。")
export type ChartQueryParams = z.infer<typeof chartQueryParamsSchema>

export const chartLinkParamsSchema = z.strictObject({
    controls: z.record(identifier, runtimeValueSchema).optional(),
    componentId: identifier,
    value: z.union([z.string().max(4000), z.number().finite(), z.boolean()]).refine((value) =>
        typeof value === "boolean" || (typeof value === "number" && !Number.isInteger(value)) || isSelectableRowKey(value),
    "图表分组值无法无损识别。"),
    chart: chartQueryParamsSchema.refine(chart => !chart.compare, "请选择主图的数据点。").optional(),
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
            key: workspaceRowKeySchema,
            controls: z.record(identifier, runtimeValueSchema).optional(),
        }).optional(),
    })
    .strict()
export type WorkspaceRuntimeParams = z.infer<typeof workspaceRuntimeParamsSchema>
