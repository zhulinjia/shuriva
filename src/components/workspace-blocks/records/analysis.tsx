import type { ReactNode } from "react"
import type { RecordView } from "@shared/schemas/workspace-blocks/record-view"
import { compareNumbers, decimal } from "../shared/scalar"
import { formatCellText } from "../table/cells/format-value"
import { pivotAxes, type RecordPage } from "./record-page"

type PivotView = Extract<RecordView, { kind: "pivot" }>
type AlertView = Extract<RecordView, { kind: "alert" }>

// Each intersection is already aggregated by the authorized database query.
// Never sum a second time or substitute zero for a missing group.
export function Pivot({ page, view }: { page: RecordPage; view: PivotView }) {
    const rows = new Map<string, Map<string, string>>()
    const columns = new Set<string>()
    const axis = pivotAxes(page)
    for (const index of page.indices) {
        const row = axis(index, view.rowField)
        const column = axis(index, view.columnField)
        const value = page.cell(index, view.valueField)?.text
        if (row == null || column == null || value == null || rows.get(row)?.has(column)) {
            return <p role="status" className="text-sm">分组标签重复或不可用，请调整分组或显示格式后重试。</p>
        }
        const cells = rows.get(row) ?? new Map<string, string>()
        cells.set(column, value)
        rows.set(row, cells)
        columns.add(column)
    }
    const names = [...columns]
    const label = (field: string) => page.visible.get(field)?.label ?? field
    return <table className="w-full text-sm whitespace-nowrap">
        <caption className="pb-2 text-left text-xs text-muted-foreground">{label(view.valueField)} · 空白交叉项显示为 —</caption>
        <thead><tr className="border-b bg-muted">
            <th scope="col" className="p-2 text-left">{label(view.rowField)} / {label(view.columnField)}</th>
            {names.map(name => <th scope="col" key={name} className="p-2 text-right">{name}</th>)}
        </tr></thead>
        <tbody>{Array.from(rows, ([name, cells]) => <tr key={name} className="border-b">
            <th scope="row" className="p-2 text-left font-medium">{name}</th>
            {names.map(column => <td key={column} className="p-2 text-right tabular-nums">{cells.get(column) ?? "—"}</td>)}
        </tr>)}</tbody>
    </table>
}

function numeric(page: RecordPage, index: number, field: string) {
    // Only inherited cells expose a value. Replacements, scripts and hidden fields stay opaque.
    const value = page.cell(index, field)?.value
    if (typeof value !== "number" && typeof value !== "string") return
    return decimal(value) ? value : undefined
}

export function Alerts({ page, view, card }: { page: RecordPage; view: AlertView; card: (index: number) => ReactNode }) {
    let skipped = 0
    const matches: number[] = []
    for (const index of page.indices) {
        const comparison = compareNumbers(numeric(page, index, view.valueField), view.threshold)
        if (comparison === undefined) skipped++
        if (comparison === (view.operator === "gt" ? 1 : -1)) matches.push(index)
    }
    const column = { ...page.visible.get(view.valueField)!, dictionary: undefined }
    return <div className="grid gap-2">
        <p role="status" className="text-sm font-medium">
            {column.label ?? column.field} {view.operator === "gt" ? "高于" : "低于"} {formatCellText(view.threshold, column)}
            <span className={matches.length ? "text-destructive" : ""}> · 本页命中 {matches.length} 条</span>
            {skipped > 0 && <span className="text-muted-foreground"> · {skipped} 条无法判断</span>}
        </p>
        {matches.map(card)}
    </div>
}

export function Insight({ page, field }: { page: RecordPage; field: string }) {
    const numbers = page.indices.flatMap(i => {
        const value = numeric(page, i, field)
        return value === undefined ? [] : [value]
    }).sort((a, b) => compareNumbers(a, b) ?? 0)
    if (!numbers.length) return <p role="status" className="text-sm">本页没有可分析的数值。</p>
    const column = { ...page.visible.get(field)!, dictionary: undefined }
    const count = BigInt(numbers.length)
    const decimals = numbers.map(value => decimal(value)!)
    const precision = Math.max(6, ...decimals.map(item => item.scale))
    const sum = decimals.reduce((total, n) => total + n.units * 10n ** BigInt(precision - n.scale), 0n)
    const mean = (sum + (sum < 0n ? -1n : 1n) * (count / 2n)) / count
    const average = String(mean) + "e-" + precision
    const items = [
        ["最小值", formatCellText(numbers[0], column)], ["最大值", formatCellText(numbers.at(-1), column)],
        ["平均值", formatCellText(average, { ...column, format: column.format && column.format !== "plain" && column.format !== "dictionary" ? column.format : "number",
            precision: column.precision ?? 2 })],
    ]
    return <>
        <p className="mb-3 text-xs text-muted-foreground">{column.label ?? field} · 本页有效数值 {numbers.length} / {page.indices.length}</p>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
            {items.map(([label, value]) => <div key={label} className="rounded-lg bg-muted/50 p-3">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums wrap-anywhere">{value}</dd>
            </div>)}
        </dl>
    </>
}
