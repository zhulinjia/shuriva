import type { ReactNode } from "react"
import type { RecordView } from "@shared/schemas/workspace-blocks/record-view"
import { warningDirections } from "@shared/schemas/workspace-blocks/warning"
import { compareNumbers, decimal } from "@shared/decimal"
import { meanOf } from "./derived"
import { DisplayLabel } from "../shared/display-label"
import type { RecordPage } from "./record-page"

type PivotView = Extract<RecordView, { kind: "pivot" }>
type AlertView = Extract<RecordView, { kind: "alert" }>

// Each intersection is already aggregated by the authorized database query.
// Never sum a second time or substitute zero for a missing group.
export function Pivot({ page, view }: { page: RecordPage; view: PivotView }) {
    const rows = new Map<number, Map<number, ReactNode>>()
    const columns = new Map<number, ReactNode>()
    const labels = new Map<number, ReactNode>()
    function labelAt(index: number, field: string) {
        const cell = page.cell(index, field)
        return cell ? <DisplayLabel {...cell} /> : "显示不可用"
    }
    for (const index of page.indices) {
        const row = page.group(index, view.rowField)
        const column = page.group(index, view.columnField)
        if (row === undefined || column === undefined || rows.get(row)?.has(column)) {
            return <p role="status" className="text-sm">分组缺失或重复，请检查查询分组。</p>
        }
        const cells = rows.get(row) ?? new Map<number, ReactNode>()
        cells.set(column, labelAt(index, view.valueField))
        rows.set(row, cells)
        if (!labels.has(row)) labels.set(row, labelAt(index, view.rowField))
        if (!columns.has(column)) columns.set(column, labelAt(index, view.columnField))
    }
    const names = [...columns.keys()]
    const label = (field: string) => page.visible.get(field)?.label ?? field
    return <table className="w-full text-sm whitespace-nowrap">
        <caption className="pb-2 text-left text-xs text-muted-foreground">{label(view.valueField)} · 空白交叉项显示为 —</caption>
        <thead><tr className="border-b bg-muted">
            <th scope="col" className="p-2 text-left">{label(view.rowField)} / {label(view.columnField)}</th>
            {names.map(name => <th scope="col" key={name} className="p-2 text-right">{columns.get(name)}</th>)}
        </tr></thead>
        <tbody>{Array.from(rows, ([name, cells]) => <tr key={name} className="border-b">
            <th scope="row" className="p-2 text-left font-medium">{labels.get(name)}</th>
            {names.map(column => <td key={column} className="p-2 text-right tabular-nums">{cells.get(column) ?? "—"}</td>)}
        </tr>)}</tbody>
    </table>
}

function numeric(page: RecordPage, index: number, field: string) {
    const value = page.input(index, field)
    if (typeof value !== "number" && typeof value !== "string") return
    return decimal(value) ? value : undefined
}

export function Alerts({ page, view, card }: { page: RecordPage; view: AlertView; card: (index: number) => ReactNode }) {
    let skipped = 0
    const matches: number[] = []
    for (const index of page.indices) {
        const comparison = compareNumbers(numeric(page, index, view.valueField), view.threshold)
        if (comparison === undefined) skipped++
        if (comparison === warningDirections[view.operator].order) matches.push(index)
    }
    const column = page.visible.get(view.valueField)!
    const threshold = page.derived(view.valueField, String(view.threshold))
    return <div className="grid gap-2">
        <p role="status" className="text-sm font-medium">
            {column.label ?? column.field} {warningDirections[view.operator].label} {threshold ? <DisplayLabel {...threshold} /> : "显示不可用"}
            <span className={matches.length ? "text-destructive" : ""}> · 本页命中 {matches.length} 条</span>
            {skipped > 0 && <span className="text-muted-foreground"> · {skipped} 条无法判断</span>}
        </p>
        {matches.map(card)}
    </div>
}

export function Insight({ page, field }: { page: RecordPage; field: string }) {
    const numbers = page.indices.flatMap(i => {
        const value = numeric(page, i, field)
        return value === undefined ? [] : [{ index: i, value }]
    }).sort((a, b) => compareNumbers(a.value, b.value) ?? 0)
    if (!numbers.length) return <p role="status" className="text-sm">本页没有可分析的数值。</p>
    const column = page.visible.get(field)!
    const average = meanOf(numbers.map(item => item.value))!
    const items = [
        ["最小值", page.cell(numbers[0]!.index, field)],
        ["最大值", page.cell(numbers.at(-1)!.index, field)],
        ["平均值", page.derived(field, average)],
    ] as const
    return <>
        <p className="mb-3 text-xs text-muted-foreground">{column.label ?? field} · 本页有效数值 {numbers.length} / {page.indices.length}</p>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
            {items.map(([label, value]) => <div key={label} className="rounded-lg bg-muted/50 p-3">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 text-xl font-semibold tabular-nums wrap-anywhere">{value ? <DisplayLabel {...value} /> : "显示不可用"}</dd>
            </div>)}
        </dl>
    </>
}
