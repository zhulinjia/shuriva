import type { QueryDetails, WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { decimal } from "../../../../shared/decimal.js"
import { aggregateLabels } from "./query-description.js"

function measure(fn: NonNullable<NonNullable<WorkspaceQuery["annotations"]>["measures"]>[number]["fn"], field: string) {
    if (fn === "countRows") return "行计数，包含空值所在行"
    if (fn === "count") return field + " 非空计数，重复值分别计算"
    if (fn === "countDistinct") return field + " 非空去重计数，相同值只计一次"
    return field + " " + aggregateLabels[fn]
}

function aggregateNotes(query: WorkspaceQuery, rows: WorkspaceQueryRow[], scripted?: ReadonlyMap<string, unknown>) {
    return (query.annotations?.measures ?? []).map(({ as, fn, field }) => {
        const description = as + " 按 " + measure(fn, field)
        if (scripted?.has(as)) return description + "。显示值由脚本处理，不推断原始值。"
        if (!rows.length) return description
        const missing = rows.filter(row => !Object.hasOwn(row, as)).length
        if (missing) return description + "。部分行缺少该输出，请核对查询。"
        const empty = rows.filter(row => row[as] === null).length
        if (empty) return description + "。本次有 " + empty + " 个空值，不能视为零。"
        const value = rows[0]?.[as]
        const numeric = typeof value === "number" || (fn !== "min" && fn !== "max")
        if (rows.length === 1 && numeric && decimal(value)?.units === 0n) return description + "。结果为零。"
        return description
    })
}

function countScope(query: WorkspaceQuery) {
    if (query.annotations?.unique) return "统计所有输出列组合去重后的行数。"
    if (query.annotations?.dimensions?.length) return "统计分组后的组数，组内记录不重复计入组数。"
    if (query.annotations?.measures?.length) return "统计聚合后的输出行数，原表为空也可能返回一行。"
    if (query.sql) return "统计查询的输出行数。"
    return "统计符合条件的记录数。"
}

// Only explain a freshly authorized primary read. Never serialize row contents, predicate values or script results.
export function queryEvidence(detail: QueryDetails, query: WorkspaceQuery | undefined, rows: WorkspaceQueryRow[], hasMore: boolean,
    scripted?: ReadonlyMap<string, unknown>) {
    if (!detail.sql || !query || query.datasourceId !== detail.datasourceId || query.table !== detail.table ||
        detail.mode === "tableTotal") return []
    if (detail.mode === "count") {
        const zero = !scripted?.has("count") && rows.length === 1 && decimal(rows[0]?.count)?.units === 0n
        return [countScope(query), zero ? "计数结果为零。" : "计数结果不受当前页大小限制。"]
    }
    const notes = [rows.length ? "本次返回 " + rows.length + " 行。" : "当前范围未返回记录，不能视为统计值为零。"]
    if (hasMore) notes.push("还有数据未展示，不能按当前结果推断全部记录。")
    else if (detail.page?.offset) notes.push("前面还有页面，本页不代表全部结果。")
    if (query.sql && !query.annotations) return [...notes, "统计范围请核对下方 SQL。"]
    if (query.annotations?.unique) notes.push("按所有输出列组合去重。")
    if (query.annotations?.dimensions?.length) notes.push("按 " + query.annotations?.dimensions.join("、") + " 分组。")
    return [...notes, ...aggregateNotes(query, rows, scripted)]
}
