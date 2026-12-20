import type { Ref } from "react"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { rangeKey, rangeLabel, timeUnits } from "@shared/calendar-days"
import { grainLabels, type ChartTimeUnit } from "@shared/time-grain"
import { rollingLimits, type TimeRange } from "@shared/schemas/time-range"
import { recentDays, shortcuts, type EditableRange } from "../shared/time-shortcuts"

const presets = [
    shortcuts.today, shortcuts.yesterday, recentDays(7), recentDays(30), recentDays(90),
    shortcuts.week, shortcuts.month, shortcuts.quarter, shortcuts.year,
]

export function GrainSelect({ unit, resolved, fixed, compact, change }: {
    unit?: ChartTimeUnit; resolved?: ChartTimeUnit; fixed: boolean; compact?: boolean
    change: (unit?: ChartTimeUnit) => void
}) {
    return <NativeSelect size={compact ? "sm" : "default"} className={compact ? "max-w-full" : "w-full"}
        aria-label={compact ? "时间粒度" : "默认时间粒度"} value={fixed ? "day" : unit ?? "auto"} disabled={fixed}
        title={fixed ? "已绑定显示脚本，保持按日统计" : "自动根据时间范围和图表宽度调整粒度"}
        onChange={e => change(e.target.value === "auto" ? undefined : e.target.value as ChartTimeUnit)}>
        <option value="auto">{resolved && !unit ? "自动（按" + grainLabels[resolved] + "）" : "自动"}</option>
        {Object.entries(grainLabels).map(([value, label]) => <option key={value} value={value}>按{label}</option>)}
    </NativeSelect>
}

export function RangeSelect({ range, change, edit, ref, compact }: {
    range?: TimeRange
    change: (range?: TimeRange) => void
    edit: (kind: EditableRange["type"]) => void
    ref?: Ref<HTMLSelectElement>
    compact?: boolean
}) {
    const key = rangeKey(range)
    const saved = range && range.type !== "fixed" && !presets.some(p => rangeKey(p) === key)
    return <NativeSelect ref={ref} className={compact ? "max-w-full" : "w-full"} size={compact ? "sm" : "default"}
        aria-label={compact ? "时间范围" : "默认时间范围"} value={range?.type === "fixed" ? "fixed" : key}
        onChange={(event) => {
            const value = event.target.value
            if (value === "fixed" || value === "rolling") edit(value)
            else if (value === rangeKey()) change()
            else {
                const selected = presets.find(p => rangeKey(p) === value)
                if (selected) change(selected)
            }
        }}>
        <option value={rangeKey()}>{rangeLabel()}</option>
        {presets.map(p => <option key={rangeKey(p)} value={rangeKey(p)}>{rangeLabel(p)}</option>)}
        {saved && <option value={key}>{rangeLabel(range)}</option>}
        <option value="rolling">自定义最近时长</option>
        <option value="fixed">自定义日期</option>
    </NativeSelect>
}

const control = "grid min-w-0 gap-1"
export function RangeFields({ range, change }: { range: EditableRange; change: (range: EditableRange) => void }) {
    if (range.type === "fixed") return <>
        <label className={control}>开始日期
            <Input type="date" required value={range.from} onChange={e => change({ ...range, from: e.target.value })} />
        </label>
        <label className={control}>结束日期
            <Input type="date" required min={range.from} max="9999-12-30" value={range.to}
                onChange={e => change({ ...range, to: e.target.value })} />
        </label>
    </>
    return <>
        <label className={control}>最近时长
            <Input type="number" required min={1} step={1} max={rollingLimits[range.unit]} value={range.count || ""}
                onChange={e => change({ ...range, count: Number(e.target.value) })} />
        </label>
        <label className={control}>时长单位
            <NativeSelect className="w-full" aria-label="时长单位" value={range.unit}
                onChange={e => change({ ...range, unit: e.target.value as typeof range.unit })}>
                {Object.entries(timeUnits).map(([unit, name]) => <option key={unit} value={unit}>{name}</option>)}
            </NativeSelect>
        </label>
    </>
}
