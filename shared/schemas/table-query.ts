import { z } from "zod"

export const identifier = z.string().min(1).max(255)
export const orderBySchema = z.strictObject({ field: identifier, direction: z.enum(["asc", "desc"]) })
export const WORKSPACE_QUERY_ROW_LIMIT = 200
export const WORKSPACE_QUERY_FILTER_LIMIT = 20

const value = z.union([z.string().max(4000), z.number().finite(), z.boolean()])
const join = z.enum(["and", "or"])

export const tableFilterRuleSchema = z.strictObject({
    field: identifier,
    operator: z.enum([
        "eq", "ne", "gt", "gte", "lt", "lte", "contains", "notContains", "in", "notIn", "between", "isNull", "notNull",
    ]),
    // Group drill-down compares the original scalar, including the time of day.
    exact: z.literal(true).optional(),
    values: z.array(value).max(50).optional(),
}).refine(({ operator, values = [], exact }) => {
    if (exact && (operator !== "eq" || values.some((item) =>
        typeof item === "number" && Number.isInteger(item) && !Number.isSafeInteger(item)))) return false
    if (operator === "isNull" || operator === "notNull") return !values.length
    if (operator === "in" || operator === "notIn") return values.length > 0
    if (operator === "contains" || operator === "notContains") {
        return values.length === 1 && typeof values[0] === "string" && values[0].length > 0
    }
    return values.length === (operator === "between" ? 2 : 1)
}, "筛选值的个数或类型与条件不符。")

const group = z.strictObject({ join, rules: z.array(tableFilterRuleSchema).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT) })
const where = z.strictObject({ join, groups: z.array(group).min(1).max(WORKSPACE_QUERY_FILTER_LIMIT) })
    .refine(({ groups }) => {
        const rules = groups.flatMap((item) => item.rules)
        return rules.length <= WORKSPACE_QUERY_FILTER_LIMIT && rules.reduce((n, rule) => n + (rule.values?.length ?? 0), 0) <= 100
    }, "最多使用 20 个条件，共 100 个值。")

const summary = z.strictObject({
    fn: z.enum(["count", "sum", "avg", "min", "max", "distinct"]),
    field: identifier.optional(),
    groupBy: identifier.optional(),
}).refine(({ fn, field }) => fn === "count" ? field === undefined : field !== undefined,
    "计数无需字段，其他汇总须指定字段。")

// Only transient v2 table reads accept these options. They are never part of a stored query or an AI tool.
export const tableQueryParamsSchema = z.strictObject({
    pageSize: z.int().min(1).max(WORKSPACE_QUERY_ROW_LIMIT).optional(),
    sorts: z.array(orderBySchema).min(1).max(5)
        .refine((items) => new Set(items.map((item) => item.field)).size === items.length, "排序字段不能重复。").optional(),
    search: z.strictObject({
        fields: z.array(identifier).min(1).max(100).refine((fields) => new Set(fields).size === fields.length),
        value: z.string().min(1).max(4000),
    }).optional(),
    where: where.optional(),
    summary: summary.optional(),
}).refine((params) => Boolean(params.pageSize || params.sorts || params.search || params.where || params.summary), "请指定表格查询条件。")

export type TableQueryParams = z.infer<typeof tableQueryParamsSchema>
export type TableFilterRule = z.infer<typeof tableFilterRuleSchema>
export type TableFilterGroup = z.infer<typeof group>
export type TableSummary = z.infer<typeof summary>
