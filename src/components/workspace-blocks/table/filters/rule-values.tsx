import type { TableFilterRule } from "@shared/schemas/table-query"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Checkbox } from "@/components/ui/checkbox"
import { selectOperator, type SearchProps } from "./rules"
import { useContext, useState } from "react"
import { WorkspaceDayContext } from "../../container/panel-context"
import { resolveTimeRange, shiftDay } from "@shared/calendar-days"
import type { TimeRange } from "@shared/schemas/time-range"
import { recentDays, shortcuts } from "../../shared/time-shortcuts"
import { filterLabel } from "../../shared/control-values"

const presets = new Map<string, TimeRange | number>([
    ["今天", shortcuts.today], ["昨天", shortcuts.yesterday],
    ["本周至今", shortcuts.week], ["本月至今", shortcuts.month],
    ["近 7 天", recentDays(7)], ["近 30 天", recentDays(30)],
    ["未来 7 天", 7], ["未来 30 天", 30],
])

function presetDates(key: string, today?: string) {
    if (!today) return
    const preset = presets.get(key)
    if (preset === undefined) return
    if (typeof preset !== "number") {
        const { from, to } = resolveTimeRange(preset, new Date(today + "T12:00:00"))
        return [from, to]
    }
    return [shiftDay(today, 1), shiftDay(today, preset)]
}

type RuleValuesProps = {
    rule: TableFilterRule
    column?: NonNullable<SearchProps["columns"]>[number]
    onChange: (values?: TableFilterRule["values"]) => void
}

export function RuleValues({ rule, column, onChange }: RuleValuesProps) {
    const today = useContext(WorkspaceDayContext)
    const [manual, setManual] = useState("")
    const operator = selectOperator(rule)
    if (operator === "isNull" || operator === "notNull" || operator === "emptyString" || operator === "notEmptyString") return null
    const values = rule.values ?? []
    if (rule.exact) return <Input aria-label="精确筛选值" value={filterLabel(column?.labels, values[0])}
        readOnly title="按原值精确匹配，可移除此条件后重新筛选" />
    const options = column?.filter?.values
    const labels = column?.labels
    const codes = options ?? (labels ? [...labels.keys()] : [])
    const choices = codes.map(value => ({ value, label: filterLabel(labels, value) }))
    const entered = manual.split(/[,，]/)
    const selected = values.filter(item => !entered.includes(String(item)))
    const isDate = column?.filter?.date
    const multiple = operator === "in" || operator === "notIn"
    if (operator === "between") {
        return (
            <div className="flex flex-wrap items-center gap-1 sm:col-span-2">
                <Input
                    aria-label="区间起始值" type={isDate ? "date" : "text"} className="w-28 min-w-28 flex-1"
                    placeholder="起始值" value={String(values[0] ?? "")} onChange={(e) => onChange([e.target.value, values[1] ?? ""])}
                />
                <span>至</span>
                <Input
                    aria-label="区间结束值" type={isDate ? "date" : "text"} className="w-28 min-w-28 flex-1"
                    placeholder="结束值" value={String(values[1] ?? "")} onChange={(e) => onChange([values[0] ?? "", e.target.value])}
                />
                <NativeSelect
                    aria-label="快捷日期" size="sm" value="" onChange={(e) => {
                        const dates = presetDates(e.target.value, today())
                        if (dates) onChange(dates)
                    }}
                >
                    <option value="" disabled>快捷日期</option>
                    {[...presets.keys()].map((preset) => <option key={preset} value={preset}>{preset}</option>)}
                </NativeSelect>
            </div>
        )
    }
    if (multiple && (choices.length || labels)) {
        return (
            <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-2 overflow-y-auto px-2 py-1 sm:col-span-2">
                {choices.map(({ label, value }) => {
                    const matches = (item: string | number | boolean) => String(item) === String(value)
                    return (
                        <label key={String(value)} className="flex min-w-0 items-center gap-2">
                            <Checkbox
                                checked={values.some(matches)}
                                onCheckedChange={(checked) => onChange(checked ? [...values, value] : values.filter((item) => !matches(item)))}
                            />
                            <span className="truncate" title={label}>{label}</span>
                        </label>
                    )
                })}
                {!options && <Input aria-label="筛选原值" placeholder="输入其他原值，用逗号分隔" value={manual}
                    onChange={event => {
                        const raw = event.target.value
                        setManual(raw)
                        onChange(raw ? [...selected, ...raw.split(/[,，]/)] : selected)
                    }} />}
            </div>
        )
    }
    if (multiple) {
        return (
            <Input
                aria-label="多个筛选值"
                placeholder="输入多个原值，用逗号分隔"
                value={values.join(",")}
                onChange={(event) => onChange(event.target.value.split(/[,，]/))}
            />
        )
    }
    if ((operator === "eq" || operator === "ne") && (choices.length || labels)) {
        const choiceIndex = choices.findIndex(({ value }) => String(value) === String(values[0]))
        return (
            <div className="flex min-w-0 flex-wrap gap-2">
                <NativeSelect
                    aria-label="筛选选项" className="w-full" value={choiceIndex}
                    onChange={(event) => {
                        setManual("")
                        onChange([choices[Number(event.target.value)].value])
                    }}
                >
                    <option value={-1} disabled>选择筛选值</option>
                    {choices.map(({ value, label }, i) => <option key={String(value)} value={i}>{label}</option>)}
                </NativeSelect>
                {!options && <Input aria-label="筛选原值" placeholder="输入其他原值" value={manual}
                    onChange={event => {
                        setManual(event.target.value)
                        onChange(event.target.value ? [event.target.value] : undefined)
                    }} />}
            </div>
        )
    }
    const date = isDate && operator !== "contains" && operator !== "notContains"
    return (
        <Input
            aria-label="筛选值" type={date ? "date" : "text"} placeholder="输入原始值" value={String(values[0] ?? "")}
            onChange={(event) => onChange(event.target.value ? [event.target.value] : undefined)}
        />
    )
}
