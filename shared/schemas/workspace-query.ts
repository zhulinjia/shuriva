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
export const queryOperation = { id: "data.query", version: 2 } as const
export const SQL_TEXT_LIMIT = 8192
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

// SQL alone defines database operations. Projection facts are recomputed when binding.
export const sqlParameterSchema = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/), scalar)
export const outputAnnotationsSchema = z.strictObject({
    dimensions: z.array(identifier).optional(),
    measures: z.array(aggregateSchema).optional(),
    unique: z.boolean().optional(),
})
export const timeAxisSchema = z.strictObject({ field: identifier, as: identifier, unit: z.enum(chartTimeUnits).optional() })
export const querySchema = z.strictObject({
    id: identifier,
    datasourceId: uuidSchema,
    operation: z.strictObject({ id: z.literal(queryOperation.id), version: z.literal(queryOperation.version) }),
    table: identifier,
    fields: z.array(identifier).min(1).max(WORKSPACE_QUERY_FIELD_LIMIT),
    sql: z.string().trim().min(1).max(SQL_TEXT_LIMIT).optional(),
    inputs: z.array(identifier).max(WORKSPACE_QUERY_FIELD_LIMIT).optional(),
    parameters: sqlParameterSchema.optional(),
    identity: identifier.optional(),
    annotations: outputAnnotationsSchema.optional(),
    timeAxis: timeAxisSchema.optional(),
    api: apiBindingSchema.optional(),
    filters: fixedFiltersSchema.default([]),
    orderBy: orderBySchema.optional(),
    limit: z.number().int().min(1).max(WORKSPACE_QUERY_ROW_LIMIT).default(50),
    offset: offsetSchema.default(0),
}).superRefine((query, context) => {
    if (query.api) {
        if (query.sql || query.identity || query.inputs || query.parameters || query.annotations || query.timeAxis ||
            query.filters.length || query.orderBy || query.offset) {
            context.addIssue({ code: "custom", message: "接口查询仅允许已声明的输入和输出。" })
        }
    } else if (!query.sql) {
        context.addIssue({ code: "custom", path: ["sql"], message: "请提交目标数据库的只读 SQL。" })
    }
    if (query.identity && !query.fields.includes(query.identity)) {
        context.addIssue({ code: "custom", path: ["identity"], message: "主键需要绑定到查询输出。" })
    }
})
export type WorkspaceQuery = z.infer<typeof querySchema>
export type ApiQuery = WorkspaceQuery & { api: NonNullable<WorkspaceQuery["api"]> }
export type SqlQuery = WorkspaceQuery & { sql: string }
export function hasRowIdentity(query: WorkspaceQuery) {
    return !!query.sql && !!query.identity && query.fields.includes(query.identity)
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
