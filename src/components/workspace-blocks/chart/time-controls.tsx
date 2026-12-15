import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { CalendarDays } from "lucide-react"
import type { ChartTime } from "@shared/schemas/workspace-blocks/chart"
import { ranges, units, type Unit } from "./calendar"

export function TimeControls({ time, change, fixed }: { time: ChartTime; change: (time: ChartTime) => void; fixed: boolean }) {
    const [open, setOpen] = useState(false)
    const rangeSelect = useRef<HTMLSelectElement>(null)
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
            <NativeSelect ref={rangeSelect} size="sm" aria-label="时间范围" value={time.range} onChange={(e) => {
                const range = e.target.value as ChartTime["range"]
                setOpen(range === "custom")
                if (range !== "custom") change({ range, unit: time.unit, fill: time.fill })
            }}>
                {Object.entries(ranges).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
            <Popover open={open} onOpenChange={(next, details) => {
                // The native picker can finish a selection with a click after change has opened this popover.
                if (details.reason === "outside-press" && details.event.target === rangeSelect.current) {
                    details.cancel()
                    return
                }
                setOpen(next)
            }}>
                <PopoverTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label="自定义日期区间" title="自定义日期区间" />}>
                    <CalendarDays />
                </PopoverTrigger>
                <PopoverContent align="end" className="max-h-[calc(100dvh-1rem)] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain">
                    <PopoverTitle>自定义时间范围</PopoverTitle>
                    <form className="grid gap-3" onSubmit={(event) => {
                        event.preventDefault()
                        const data = new FormData(event.currentTarget)
                        const from = String(data.get("from"))
                        const to = String(data.get("to"))
                        if (!from || !to || from > to) return
                        change({ ...time, range: "custom", from, to })
                        setOpen(false)
                    }}>
                        <label className="grid gap-1 text-xs">开始日期<Input type="date" name="from" required defaultValue={time.from}
                            onChange={(e) => { const end = e.target.form?.elements.namedItem("to"); if (end instanceof HTMLInputElement) end.min = e.target.value }} /></label>
                        <label className="grid gap-1 text-xs">结束日期<Input type="date" name="to" required min={time.from} defaultValue={time.to} /></label>
                        <Button type="submit" size="sm">应用区间</Button>
                    </form>
                </PopoverContent>
            </Popover>
            <NativeSelect size="sm" aria-label="时间粒度" value={time.unit ?? "day"} disabled={fixed}
                title={fixed ? "已绑定显示脚本，保持按日统计" : "按数据源日历重新统计"}
                onChange={(e) => change({ ...time, unit: e.target.value as Unit })}>
                {Object.entries(units).map(([value, label]) => <option key={value} value={value}>按{label}</option>)}
            </NativeSelect>
        </div>
    )
}
