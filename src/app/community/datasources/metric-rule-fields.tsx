import { Plus, X } from "lucide-react"
import { WORKSPACE_QUERY_FILTER_LIMIT, workspaceAggregateFunctions, workspaceFilterOperators } from "@shared/schemas/workspace-query"
import { aggregateLabels } from "@/components/workspace-blocks/shared/query-description"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { createClientId } from "@/lib/client-id"
import type { ConditionDraft, MetricDraft } from "./metric-rule"
import { selectStyle, type TableSettings } from "./source-settings-types"

type Columns = TableSettings["table"]["columns"]
const operators = { eq: "等于", ne: "不等于", gt: "大于", gte: "大于等于", lt: "小于", lte: "小于等于", contains: "包含" }
const types = { text: "文本", number: "数值", boolean: "布尔", null: "空值", empty: "空字符串" }

function Condition({ columns, condition, index, update, remove }: {
    columns: Columns; condition: ConditionDraft; index: number
    update: (next: ConditionDraft) => void; remove: () => void
}) {
    const { field, kind, operator, value } = condition
    const change = (next: Partial<ConditionDraft>) => update({ ...condition, ...next })
    const equality = operator === "eq" || operator === "ne"
    return <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <select className={selectStyle + " flex-1 basis-28"} aria-label={"条件字段 " + index} value={field}
            onChange={e => change({ field: e.target.value })}>
            <option value="">选择字段</option>
            {columns.map(column => <option key={column.name} value={column.name}>{column.name} · {column.type}</option>)}
        </select>
        <select className={selectStyle} aria-label={"比较方式 " + index} value={operator} onChange={e => {
            const next = workspaceFilterOperators.find(op => op === e.target.value)
            if (!next) return
            const reset = next === "contains" && kind !== "text" || !["eq", "ne"].includes(next) && ["null", "empty"].includes(kind)
            change({ operator: next, ...(reset && { kind: "text", value: "" }) })
        }}>
            {workspaceFilterOperators.map(op => <option key={op} value={op}>{operators[op]}</option>)}
        </select>
        {operator !== "contains" && <select className={selectStyle} aria-label={"条件类型 " + index} value={kind}
            onChange={e => change({ kind: e.target.value as ConditionDraft["kind"], value: e.target.value === "boolean" ? "true" : "" })}>
            {Object.entries(types).map(([key, name]) => (equality || !["null", "empty"].includes(key)) &&
                <option key={key} value={key}>{name}</option>)}
        </select>}
        {kind === "boolean" ? <select aria-label={"比较值 " + index} className={selectStyle} value={value}
            onChange={e => change({ value: e.target.value })}><option value="true">是</option><option value="false">否</option></select>
            : (kind === "text" || kind === "number") && <Input maxLength={4000} className="min-w-0 flex-1 basis-28"
                aria-label={"比较值 " + index} type={kind} placeholder="填写比较值" value={value} onChange={e => change({ value: e.target.value })} />}
        <Button size="icon-sm" variant="ghost" aria-label={"移除条件 " + index} onClick={remove}><X /></Button>
    </div>
}

export function MetricRuleFields({ columns, metric, update }: {
    columns: Columns; metric?: MetricDraft; update: (next?: MetricDraft) => void
}) {
    return <div className="grid min-w-0 gap-2">
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">聚合方式
                <select className={selectStyle} value={metric?.fn ?? ""} onChange={e => {
                    const fn = workspaceAggregateFunctions.find(fn => fn === e.target.value)
                    update(fn ? { filters: [], ...metric, fn } : undefined)
                }}>
                    <option value="">不设为指标</option>
                    {workspaceAggregateFunctions.map(fn => <option key={fn} value={fn}>{aggregateLabels[fn]}</option>)}
                </select>
            </label>
            {metric && <label className="grid min-w-0 gap-1">时间字段
                <select className={selectStyle} value={metric.timeField ?? ""}
                    onChange={e => update({ ...metric, timeField: e.target.value || undefined })}>
                    <option value="">可选，设置后支持时间趋势</option>
                    {columns.map(column => <option key={column.name} value={column.name}>{column.name} · {column.type}</option>)}
                </select>
            </label>}
        </div>
        {metric && <>
            <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="text-xs text-muted-foreground">固定条件需全部满足。条件值仅保存在数据源中。</span>
                <Button size="xs" variant="outline" disabled={metric.filters.length >= WORKSPACE_QUERY_FILTER_LIMIT}
                    onClick={() => update({ ...metric, filters: [...metric.filters,
                        { id: createClientId(), field: "", operator: "eq", kind: "text", value: "" }] })}>
                    <Plus />添加条件
                </Button>
            </div>
            {metric.filters.map((condition, index) => <Condition key={condition.id} index={index + 1} condition={condition} columns={columns}
                update={next => update({ ...metric, filters: metric.filters.map(item => item.id === next.id ? next : item) })}
                remove={() => update({ ...metric, filters: metric.filters.filter(item => item.id !== condition.id) })} />)}
        </>}
    </div>
}
