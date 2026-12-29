import { DisplayLabel } from "../shared/display-label"
import { useState, type ReactNode } from "react"
import { NativeSelect } from "@/components/ui/native-select"
import type { RecordPage } from "./record-page"

type ScheduleProps = { page: RecordPage; field: string; card: (index: number) => ReactNode }

function group(page: RecordPage, label: (i: number) => string) {
    const groups = new Map<string, number[]>()
    for (const index of page.indices) {
        const key = label(index)
        const items = groups.get(key) ?? []
        items.push(index)
        groups.set(key, items)
    }
    return groups
}

export function Kanban({ page, field, card }: ScheduleProps) {
    const groups = group(page, i => String(page.group(i, field)))
    return <div className="flex items-start gap-3 overflow-x-auto pb-2">
        {Array.from(groups, ([key, items]) => {
            const label = page.cell(items[0]!, field)
            return <section key={key} data-record-group={label?.text} className="grid w-72 max-w-[90%] min-w-0 shrink-0 gap-2 rounded-xl bg-muted/60 p-2">
                <h3 className="px-1 py-1 text-sm font-medium wrap-anywhere">{label ? <DisplayLabel {...label} /> : "显示不可用"} · {items.length}</h3>
                {items.map(card)}
            </section>
        })}
    </div>
}

// Use the date in the projected value. Converting to the browser time zone can move a date-only event a day back.
function isoDay(input: unknown) {
    if (typeof input !== "string") return
    const day = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/u.exec(input)?.[1]
    if (!day) return
    const parsed = new Date(day + "T00:00:00Z")
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day) return day
}

export function Calendar({ page, field, card }: ScheduleProps) {
    const [selected, select] = useState("")
    const groups = group(page, index => isoDay(page.input(index, field)) ?? "")
    const months = [...new Set([...groups.keys()].filter(Boolean).map(day => day.slice(0, 7)))].sort()
    const month = months.includes(selected) ? selected : months[0]
    const scripted = page.scripted(field)
    const start = new Date(month + "-01T00:00:00Z")
    const blanks = (start.getUTCDay() + 6) % 7
    const last = new Date(start)
    last.setUTCMonth(last.getUTCMonth() + 1, 0)
    const unscheduled = groups.get("")
    return <div className="@container/calendar grid min-w-0 grid-cols-1 gap-3">
        {month && <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <NativeSelect aria-label="选择记录月份" value={scripted ? months.indexOf(month) : month}
                    onChange={event => select(scripted ? months[Number(event.target.value)]! : event.target.value)}>
                    {months.map((item, index) => <option key={item} value={scripted ? index : item}>
                        {scripted ? "月份 " + (index + 1) : item}
                    </option>)}
                </NativeSelect>
                按来源日期显示 · 仅列出本页有记录的月份
            </div>
            <div className="grid gap-1 @min-[980px]/calendar:grid-cols-7">
                {["一", "二", "三", "四", "五", "六", "日"].map(day =>
                    <div key={day} className="hidden py-1 text-center text-xs text-muted-foreground @min-[980px]/calendar:block">周{day}</div>)}
                {Array.from({ length: blanks }, (_, i) => <div key={i} className="hidden @min-[980px]/calendar:block" />)}
                {Array.from({ length: last.getUTCDate() }, (_, i) => {
                    const day = month + "-" + String(i + 1).padStart(2, "0")
                    const items = groups.get(day)
                    const label = scripted && items ? page.cell(items[0]!, field) : undefined
                    return <section key={day} data-record-group={scripted ? label?.text : day}
                        className={(items ? "grid" : "hidden") + " min-h-16 min-w-0 content-start gap-1 rounded-md bg-muted/50 p-1 @min-[980px]/calendar:grid"}>
                        <h3 className="p-1 text-xs font-medium">{!scripted ? <time dateTime={day}>{day}</time>
                            : label ? <DisplayLabel {...label} /> : items ? "显示不可用" : null}</h3>
                        {items?.map(card)}
                    </section>
                })}
            </div>
        </>}
        {unscheduled && <section className="grid gap-2"><h3 className="text-sm">日期缺失或无法识别</h3>{unscheduled.map(card)}</section>}
    </div>
}
