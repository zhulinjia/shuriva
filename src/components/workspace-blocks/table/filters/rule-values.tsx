import type { TableFilterRule } from "@shared/schemas/table-query"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Checkbox } from "@/components/ui/checkbox"
import { selectOperator } from "./rules"

const presets = ["今天", "昨天", "本周至今", "本月至今", "近 7 天", "近 30 天", "未来 7 天", "未来 30 天"]

function presetDates(key: string) {
    const today = new Date()
    const day = (offset: number) => {
        const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, 12)
        return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((v) => String(v).padStart(2, "0")).join("-")
    }
    const monday = -((today.getDay() + 6) % 7)
    switch (key) {
        case "昨天": return [day(-1), day(-1)]
        case "本周至今": return [day(monday), day(0)]
        case "本月至今": return [day(1 - today.getDate()), day(0)]
        case "近 7 天": return [day(-6), day(0)]
        case "近 30 天": return [day(-29), day(0)]
        case "未来 7 天": return [day(1), day(7)]
        case "未来 30 天": return [day(1), day(30)]
        default: return [day(0), day(0)]
    }
}

type RuleValuesProps = {
    rule: TableFilterRule
    column?: WorkspaceTableColumn
    onChange: (values?: TableFilterRule["values"]) => void
}

export function RuleValues({ rule, column, onChange }: RuleValuesProps) {
    const operator = selectOperator(rule)
    if (operator === "isNull" || operator === "notNull" || operator === "emptyString" || operator === "notEmptyString") return null
    const values = rule.values ?? []
    if (rule.exact) return <Input aria-label="分组原值" value={String(values[0] ?? "")} readOnly title="按原始分组值精确匹配，可移除此条件后重新筛选" />
    const dictionary = column?.dictionary ?? []
    const isDate = ["date", "datetime", "relativeTime"].includes(column?.format ?? "")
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
                    aria-label="快捷日期" size="sm" value="" onChange={(e) => onChange(presetDates(e.target.value))}
                >
                    <option value="" disabled>快捷日期</option>
                    {presets.map((preset) => <option key={preset} value={preset}>{preset}</option>)}
                </NativeSelect>
            </div>
        )
    }
    if (multiple && dictionary.length) {
        return (
            <div className="flex max-h-32 flex-wrap gap-x-4 gap-y-2 overflow-y-auto px-2 py-1 sm:col-span-2">
                {dictionary.map(({ label, value }) => {
                    const matches = (item: string | number | boolean) => String(item) === String(value)
                    return (
                        <label key={String(value)} className="flex min-w-0 items-center gap-2">
                            <Checkbox
                                checked={values.some(matches)}
                                onCheckedChange={(checked) => onChange(checked ? [...values, value] : values.filter((item) => !matches(item)))}
                            />
                            <span className="truncate" title={String(value)}>{label}</span>
                        </label>
                    )
                })}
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
    if ((operator === "eq" || operator === "ne") && dictionary.length) {
        const selected = dictionary.findIndex(({ value }) => String(value) === String(values[0]))
        return (
            <NativeSelect
                aria-label="筛选选项" className="w-full" value={selected}
                onChange={(event) => onChange([dictionary[Number(event.target.value)].value])}
            >
                <option value={-1} disabled>选择筛选值</option>
                {dictionary.map(({ value, label }, i) => <option key={String(value)} value={i}>{label}</option>)}
            </NativeSelect>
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
