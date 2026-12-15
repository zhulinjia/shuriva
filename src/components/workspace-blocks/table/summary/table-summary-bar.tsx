import { useId, useState } from "react"
import { ChevronDown, Sigma } from "lucide-react"
import type { TableSummary } from "@shared/schemas/table-query"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import type { BlockResult } from "../../shared/types"
import { formatCellText } from "../cells/format-value"
import { summarizeRows, type Subtotal, type SummaryResult, type SummaryValue } from "./summarize-rows"

const labels = { count: "记录数", sum: "求和", avg: "平均值", min: "最小值", max: "最大值", distinct: "去重计数" }
const scopes = { page: "当前页", selected: "本页已选", all: "全部匹配" }
type Scope = keyof typeof scopes

type SummaryProps = {
    fields: readonly string[]
    columns?: readonly WorkspaceTableColumn[]
    rows: readonly WorkspaceQueryRow[]
    selected: readonly number[]
    summary?: TableSummary
    onSummary: (next?: TableSummary) => void
    result?: BlockResult
    onDrill?: (field: string, value: SummaryValue) => void
}

function scalar(value: unknown): value is SummaryValue {
    return value === null || typeof value === "number" || typeof value === "string" || typeof value === "boolean"
}

function serverTotals(result: BlockResult, spec: TableSummary): SummaryResult {
    const rows: Subtotal[] = []
    for (const row of result.rows) {
        if (!scalar(row.value) || (spec.groupBy && !scalar(row.group))) return { error: "汇总结果不可用，请更换字段后重试。" }
        rows.push({ group: spec.groupBy && scalar(row.group) ? row.group : undefined, value: row.value })
    }
    return { rows }
}

function displayTotal(value: SummaryValue, fn: TableSummary["fn"], column?: WorkspaceTableColumn) {
    if (value === null) return "无非空值"
    if (fn === "count" || fn === "distinct") return formatCellText(value, { format: "number" })
    if (fn === "min" || fn === "max") return formatCellText(value, column)
    if (column?.format === "currency" || column?.format === "percent" || column?.format === "duration" ||
        column?.format === "number" || column?.format === "progress") {
        return formatCellText(value, { ...column, dictionary: undefined })
    }
    return formatCellText(value, { format: "number" })
}

function groupLabel(group: SummaryValue, column?: WorkspaceTableColumn) {
    return group === null ? "空值 (NULL)" : group === "" ? "空字符串" : formatCellText(group, column)
}

function Drill({ group, field, label, onDrill, local }: {
    local: boolean
    group: SummaryValue; field: string; label: string; onDrill?: SummaryProps["onDrill"]
}) {
    const lossyDate = local && typeof group === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(group)
    const canFilter = typeof group === "string"
        ? group.length <= 4000 && !/^\[二进制 · \d+ 字节\]$/.test(group)
        : typeof group !== "number" || !Number.isInteger(group) || Number.isSafeInteger(group)
    return (
        <>
            <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
            {lossyDate && <span className="text-muted-foreground">请切换到全部匹配后筛选</span>}
            {onDrill && canFilter && !lossyDate && (
                <Button
                    size="xs" type="button" variant="ghost" aria-label={"筛选此组 " + label}
                    title="将本组条件应用于整张表" onClick={() => onDrill(field, group)}
                >筛选此组</Button>
            )}
        </>
    )
}

function Totals({ spec, scope, rows, selected, result, columns, onDrill }: Pick<SummaryProps,
    "rows" | "selected" | "result" | "columns" | "onDrill"> & { spec: TableSummary; scope: Scope }) {
    const field = columns?.find((column) => column.field === spec.field)
    const grouped = columns?.find((column) => column.field === spec.groupBy)
    let totals: SummaryResult
    if (scope === "all") {
        if (!result || result.status === "loading" || result.refreshing) return <p role="status">正在计算全部匹配记录…</p>
        if (result.status === "paused") return <p role="status">网络已断开，恢复后将重新计算。</p>
        if (result.failure || result.status === "error") return (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
                {result.failure?.message ?? "本次汇总失败。"}
                {result.failure?.retryable && <Button type="button" size="xs" variant="outline" onClick={() => result.refresh()}>重试汇总</Button>}
            </div>
        )
        totals = serverTotals(result, spec)
    } else {
        const indexes = new Set(selected)
        const current = scope === "page" ? rows : rows.filter((_, index) => indexes.has(index))
        if (scope === "selected" && !current.length) return <p role="status">请先点击「选择行」，勾选需要汇总的记录。</p>
        totals = summarizeRows(current, spec, field)
    }
    if ("error" in totals) return <p role="alert" className="text-destructive">{totals.error}</p>
    if (totals.rows.length === 0) return <p role="status">当前范围内没有匹配的记录。</p>
    const names = totals.rows.map(({ group }) => group === undefined ? "" : groupLabel(group, grouped))
    const counts = new Map<string, number>()
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
    return (
        <div aria-live="polite" className="grid min-w-0 gap-1">
            <span className="text-muted-foreground">
                {scopes[scope]} · {field?.label ?? spec.field}{labels[spec.fn]}
                {spec.groupBy && " · 按" + (grouped?.label ?? spec.groupBy) + "分组"}
                {spec.fn !== "count" && " · 忽略空值 (NULL)"}
            </span>
            <ul className="max-h-52 min-w-0 divide-y overflow-y-auto">
                {totals.rows.map(({ group, value }, index) => (
                    <li key={index} className="flex items-center gap-2 py-1">
                        {spec.groupBy && group !== undefined && (
                            <Drill local={scope !== "all"} group={group} field={spec.groupBy}
                                label={counts.get(names[index]!) === 1 ? names[index]! : names[index] + " · " + JSON.stringify(group)}
                                onDrill={onDrill} />
                        )}
                        <strong className="max-w-full text-sm font-semibold wrap-anywhere tabular-nums">
                            {displayTotal(value, spec.fn, field)}
                        </strong>
                    </li>
                ))}
            </ul>
            {scope !== "all" && (spec.groupBy || spec.fn === "distinct" || spec.fn === "min" || spec.fn === "max") && (
                <p className="text-muted-foreground">
                    本页按返回原值分组和去重。数字和数字文本按数值比较，其他文本按本机规则比较，可能与数据库不同。
                </p>
            )}
            {scope === "all" && result?.hasMore && <p role="status" className="text-warning">
                仅展示前 {totals.rows.length} 组，还有更多分组，请缩小筛选范围。
            </p>}
        </div>
    )
}

export function TableSummaryBar({ fields, columns, summary, onSummary, ...props }: SummaryProps) {
    const [open, setOpen] = useState(Boolean(summary))
    const [localScope, setLocalScope] = useState<"page" | "selected">("page")
    const [localSpec, setLocalSpec] = useState<TableSummary>({ fn: "count" })
    const id = useId()
    const spec = summary ?? localSpec
    const scope: Scope = summary ? "all" : localScope
    const choices = fields.map((field) => (
        <option key={field} value={field}>{columns?.find((column) => column.field === field)?.label ?? field}</option>
    ))
    function change(next: TableSummary) {
        setLocalSpec(next)
        if (summary) onSummary(next)
    }
    function changeScope(next: Scope) {
        if (next === "all") onSummary(spec)
        else {
            setLocalScope(next)
            if (summary) {
                setLocalSpec(summary)
                onSummary()
            }
        }
    }
    return (
        <section className="min-w-0 border-t px-3 py-1.5 text-xs" aria-label="表格汇总">
            <div className="flex flex-wrap items-center gap-1.5 [&>[data-slot=native-select-wrapper]]:max-w-full">
                <Button
                    size="xs" variant="ghost" type="button" aria-expanded={open} aria-controls={id}
                    onClick={() => { if (open && summary) onSummary(); setOpen(!open) }}
                >
                    <Sigma aria-hidden />汇总<ChevronDown aria-hidden className={open ? "rotate-180" : undefined} />
                </Button>
                {open && (
                    <>
                        <NativeSelect size="sm" aria-label="汇总范围" value={scope} onChange={(e) => changeScope(e.target.value as Scope)}>
                            {Object.entries(scopes).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                        </NativeSelect>
                        <NativeSelect size="sm" aria-label="汇总方式" value={spec.fn} onChange={(event) => {
                            const fn = event.target.value as TableSummary["fn"]
                            change({ ...spec, fn, field: fn === "count" ? undefined : spec.field ?? fields[0] })
                        }}>
                            {Object.entries(labels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                        </NativeSelect>
                        {spec.fn !== "count" && (
                            <NativeSelect
                                size="sm" aria-label="汇总字段" value={spec.field}
                                onChange={(e) => change({ ...spec, field: e.target.value })}
                            >{choices}</NativeSelect>
                        )}
                        <NativeSelect
                            size="sm" aria-label="汇总分组" value={spec.groupBy ?? ""}
                            onChange={(e) => change({ ...spec, groupBy: e.target.value || undefined })}
                        ><option value="">不分组</option>{choices}</NativeSelect>
                    </>
                )}
            </div>
            <div id={id} hidden={!open} className="px-2 pt-2">
                {open && <Totals {...props} spec={spec} scope={scope} columns={columns} />}
            </div>
        </section>
    )
}
