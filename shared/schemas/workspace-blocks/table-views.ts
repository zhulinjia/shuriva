import { z } from "zod"
import { identifier, tableQueryParamsSchema, WORKSPACE_QUERY_FILTER_LIMIT } from "../table-query.js"

export const MAX_TABLE_VIEWS = 20
export function reservedConditions(count: number, controls?: readonly { operator: string }[]) {
    return controls?.reduce((sum, item) => sum + (item.operator === "range" ? 2 : 1), count) ?? count
}

export const DEFAULT_TABLE_VIEW = "默认视图"

// Layout snapshots never copy display rules, query identities, data rows, or business actions.
const viewColumn = z.strictObject({
    field: identifier,
    order: z.int().min(0).max(99),
    width: z.int().min(64).max(800).optional(),
    pin: z.enum(["left", "right", "none"]).optional(),
    hidden: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
    wrap: z.boolean().optional(),
})

const { pageSize, sorts, search, where } = tableQueryParamsSchema.shape
const viewOptions = z.strictObject({ pageSize, sorts, search, where })
    .refine((options) => Boolean(options.pageSize || options.sorts || options.search || options.where), "视图查询条件不能为空。")

const viewSchema = z.strictObject({
    name: z.string().trim().min(1, "请输入视图名称。").max(60, "视图名称最多 60 个字符。")
        .refine((name) => name !== DEFAULT_TABLE_VIEW, "请使用其他名称，默认视图由系统保留。"),
    columns: z.array(viewColumn).min(1).max(100)
        .refine((items) => new Set(items.map(({ field }) => field)).size === items.length, "同一列只能设置一次。")
        .refine((items) => new Set(items.map(({ order }) => order)).size === items.length, "视图列顺序不能重复。")
        .refine((items) => items.some((item) => !item.hidden), "请至少保留一个可见的查询列。"),
    options: viewOptions.optional(),
})

export type TableView = z.infer<typeof viewSchema>

export const tableViewsSchema = z.array(viewSchema).max(MAX_TABLE_VIEWS, "每张表最多保存 20 个视图。")
    .refine((items) => new Set(items.map(({ name }) => name.toLowerCase())).size === items.length, "已有同名视图，请改名或更新原视图。")

export function validateViewReferences(views: readonly TableView[] | undefined, fields: readonly string[], fixedCount = 0) {
    if (!views?.length) return true
    const outputs = new Set(fields)
    return views.every(({ columns, options }) => {
        if (columns.some(({ field }) => !outputs.has(field)) || options?.sorts?.some(({ field }) => !outputs.has(field)) ||
            options?.search?.fields.some((field) => !outputs.has(field))) return false
        const rules = options?.where?.groups.flatMap(({ rules }) => rules) ?? []
        return fixedCount + rules.length + Number(Boolean(options?.search)) <= WORKSPACE_QUERY_FILTER_LIMIT &&
            rules.every(({ field }) => outputs.has(field))
    })
}
