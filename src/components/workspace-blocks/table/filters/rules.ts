import { filterLabel, type Labels } from "../../shared/control-values.js"
import { tableQueryParamsSchema, WORKSPACE_QUERY_FILTER_LIMIT } from "@shared/schemas/table-query"
import type { TableFilterGroup, TableFilterRule, TableQueryParams } from "@shared/schemas/table-query"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"

export type SearchProps = {
    fields: readonly string[]
    columns?: readonly (WorkspaceTableColumn & { labels?: Labels; filter?: import("@shared/schemas/workspace-results").FilterOption })[]
    value?: TableQueryParams
    fixedCount?: number
    onChange: (value?: TableQueryParams) => void
}

export type Where = NonNullable<TableQueryParams["where"]>
export type Join = TableFilterGroup["join"]
export type Operator = TableFilterRule["operator"] | "emptyString" | "notEmptyString"

export const operations = {
    eq: "等于", ne: "不等于", contains: "包含", notContains: "不包含", gt: "大于", gte: "大于等于",
    lt: "小于", lte: "小于等于", between: "介于", in: "属于", notIn: "不属于",
    isNull: "为空 (NULL)", notNull: "非空 (非 NULL)", emptyString: "空字符串", notEmptyString: "非空字符串",
} satisfies Record<Operator, string>

export function selectOperator({ operator, values }: TableFilterRule): Operator {
    if (values?.[0] === "") {
        if (operator === "eq") return "emptyString"
        if (operator === "ne") return "notEmptyString"
    }
    return operator
}

export function makeRule(field: string, operator: Operator = "eq"): TableFilterRule {
    if (operator === "emptyString" || operator === "notEmptyString") {
        return { field, operator: operator === "emptyString" ? "eq" : "ne", values: [""] }
    }
    return { field, operator }
}

export function ruleLabel(rule: TableFilterRule, column?: NonNullable<SearchProps["columns"]>[number]) {
    const op = selectOperator(rule)
    const values = rule.values?.map(item => filterLabel(column?.labels, item))
    const suffix = op === "emptyString" || op === "notEmptyString" ? "" : values?.join(op === "between" ? " 至 " : "、")
    return [column?.label ?? rule.field, rule.exact && op === "eq" ? "精确等于" : operations[op], suffix].filter(Boolean).join(" ")
}

export function removeRule(where: Where, groupIndex: number, ruleIndex: number): Where | undefined {
    const groups = where.groups.map((group, i) => i !== groupIndex ? group : {
        ...group, rules: group.rules.filter((_, j) => j !== ruleIndex),
    }).filter(({ rules }) => rules.length > 0)
    return groups.length ? { ...where, groups } : undefined
}

export function queryError(params: TableQueryParams, fixed: number) {
    const rules = params.where?.groups.flatMap((group) => group.rules) ?? []
    if (fixed + rules.length + Number(Boolean(params.search)) > WORKSPACE_QUERY_FILTER_LIMIT) {
        return `含固定条件和搜索在内最多 ${WORKSPACE_QUERY_FILTER_LIMIT} 项，请减少条件。`
    }
    if (params.search && params.search.value.length > 4000) return "搜索内容最多 4000 个字符，请缩短后重试。"
    if (rules.some((rule) => (rule.values?.length ?? 0) > 50)) return "单个多选条件最多包含 50 个值。"
    if (rules.some(({ operator, values }) => (operator === "between" || operator === "in" || operator === "notIn")
        && values?.some((value) => value === ""))) return "请补全区间或多选条件，不要留空值。"
    if (rules.some((rule) => rule.values?.some((value) => String(value).length > 4000))) return "每个筛选值最多 4000 个字符。"
    if (rules.reduce((n, rule) => n + (rule.values?.length ?? 0), 0) > 100) return "筛选值合计不能超过 100 个，请减少选项。"
    if (!tableQueryParamsSchema.safeParse(params).success) return "请补全筛选值，区间需要同时填写起始值和结束值。"
}

export function updateQuery(props: SearchProps, patch: Pick<TableQueryParams, "where" | "search">) {
    const next = { ...props.value, ...patch }
    if (!next.search && !next.where && !next.sorts && !next.pageSize) {
        props.onChange(undefined)
        return
    }
    const problem = queryError(next, props.fixedCount ?? 0)
    if (problem) return problem
    props.onChange(next)
}
