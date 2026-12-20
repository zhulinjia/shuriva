import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { timeRangeSchema } from "@shared/schemas/time-range"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { CalendarDays } from "lucide-react"
import type { Unit, ChartViewTime } from "./calendar"
import { GrainSelect, RangeFields, RangeSelect } from "./range-options"
import { selectRange, type EditableRange } from "../shared/time-shortcuts"

export function TimeControls({ time, change, fixed, resolved }: {
    time: ChartViewTime; change: (time: ChartViewTime) => void; fixed: boolean; resolved?: Unit
}) {
    const [draft, setDraft] = useState<EditableRange>()
    const rangeSelect = useRef<HTMLSelectElement>(null)
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
            <RangeSelect ref={rangeSelect} compact range={time.range} change={range => {
                setDraft(undefined)
                change({ range, unit: time.unit, fill: time.fill })
            }} edit={kind => setDraft(selectRange(time.range, kind))} />
            <Popover open={!!draft} onOpenChange={(next, details) => {
                // The native picker can finish a selection with a click after change has opened this popover.
                if (details.reason === "outside-press" && details.event.target === rangeSelect.current) {
                    details.cancel()
                    return
                }
                setDraft(next ? selectRange(time.range, "fixed") : undefined)
            }}>
                <PopoverTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label="自定义日期区间" title="自定义日期区间" />}>
                    <CalendarDays />
                </PopoverTrigger>
                <PopoverContent align="end" className="max-h-[calc(100dvh-1rem)] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain">
                    <PopoverTitle>自定义时间范围</PopoverTitle>
                    {draft && <form className="grid gap-3 text-label" onSubmit={event => {
                        event.preventDefault()
                        const parsed = timeRangeSchema.safeParse(draft)
                        if (!parsed.success) return
                        change({ range: parsed.data, unit: time.unit, fill: time.fill })
                        setDraft(undefined)
                    }}>
                        <RangeFields range={draft} change={setDraft} />
                        <Button type="submit" size="sm">应用区间</Button>
                    </form>}
                </PopoverContent>
            </Popover>
            <GrainSelect compact unit={time.unit} resolved={resolved} fixed={fixed}
                change={unit => change({ ...time, unit, anchor: time.clip ? time.anchor : undefined })} />
        </div>
    )
}
