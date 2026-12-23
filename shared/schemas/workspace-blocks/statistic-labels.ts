import { z } from "zod"
import type { WorkspaceQuery } from "../workspace-query.js"
import { identifier } from "./common.js"

export const fieldLabel = z.string().trim().min(1).max(120).describe("仅用于展示的字段名称，不改变查询结果的键。")
export const statisticLabels = z.array(z.strictObject({ field: identifier, label: fieldLabel })).min(1).max(200)
    .refine((items) => new Set(items.map((item) => item.field)).size === items.length, "同一字段只能设置一个显示名。")
export type StatisticLabels = z.infer<typeof statisticLabels>

type Display = { type: "metric"; field: string } | { type: "chart"; xField: string; yField: string; series?: { field: string }[] }

/** Only names rendered by this component or its statistical description, never sample/filter values. */
export function statisticFields(component: Display, query: WorkspaceQuery) {
    return new Set([
        ...(component.type === "chart" ? [component.xField, component.yField, ...(component.series ?? []).map((s) => s.field)] : [component.field]),
        ...(query.distinct ? query.fields : []),
        ...(query.groupBy ?? []),
        ...(query.timeBucket ? [query.timeBucket.field, query.timeBucket.as] : []),
        ...(query.aggregates ?? []).flatMap(({ fn, field, as }) => fn === "countRows" ? [as] : [field, as]),
        ...query.filters.map(({ field }) => field),
        ...(query.having ?? []).map(({ field }) => field),
    ])
}
