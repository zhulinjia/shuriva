import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import {
    compatibleScale, tableColumnFormats, tableCurrencies, tableFormatLabels, tableTimeZones, tableTones, type TableTone,
} from "@shared/schemas/workspace-blocks/table-format"
import { supportsColumnFormat } from "@shared/schemas/workspace-blocks/value-format"
import type { BlockResult } from "../../shared/types"
import { DisplayRuleSettings } from "./display-rule-settings"
import type { DisplayFormulaTools } from "./display-formula-types"

const colors = { gray: "灰色", blue: "蓝色", green: "绿色", red: "红色", orange: "橙色", gold: "金色", purple: "紫色" }
const operators = { eq: "等于", ne: "不等于", contains: "包含", gt: "大于", lt: "小于", withinDays: "未来天数", expired: "已过期", isEmpty: "为空" }
type Operator = keyof typeof operators
type Patch = Partial<Omit<Column, "field">>

function FormatControls({ column, query, update }: { column: Column; query: WorkspaceQuery; update: (patch: Patch) => void }) {
    const { field, format = "plain", ...options } = column
    const formats = tableColumnFormats.filter((id) => supportsColumnFormat(query, { field, format: id }))
    const scaleAllowed = (scale: Column["scale"]) => compatibleScale({ format, scale }) && supportsColumnFormat(query, { field, format, scale })
    return (
        <>
            <NativeSelect aria-label="显示格式" className="w-full" size="sm" value={format}
                onChange={(e) => update({ format: e.target.value as Column["format"], scale: undefined })}>
                {formats.map((id) => <option value={id} key={id}>{tableFormatLabels[id]}</option>)}
            </NativeSelect>
            {["number", "currency", "percent", "progress"].includes(format) && (
                <div className="flex flex-wrap gap-1">
                    {format !== "progress" && <NativeSelect aria-label="显示单位" size="sm" value={options.scale ?? "unit"}
                        onChange={(e) => update({ scale: e.target.value as Column["scale"] })}>
                        <option value="unit">{format === "percent" ? "比例（0.5 = 50%）" : "原单位"}</option>
                        {scaleAllowed("percent") && <option value="percent">百分数（50 = 50%）</option>}
                        {scaleAllowed("cents") && <option value="cents">分转元</option>}
                        {scaleAllowed("wan") && <option value="wan">元转万元</option>}
                    </NativeSelect>}
                    {format === "currency" && (
                        <NativeSelect aria-label="币种" size="sm" value={options.currency ?? "CNY"}
                            onChange={(e) => update({ currency: e.target.value as Column["currency"] })}>
                            {tableCurrencies.map((unit) => <option key={unit}>{unit}</option>)}
                        </NativeSelect>
                    )}
                    <NativeSelect aria-label="小数位" size="sm" value={options.precision ?? ""}
                        onChange={(e) => update({ precision: e.target.value ? Number(e.target.value) : undefined })}>
                        <option value="">自动精度</option>
                        {Array.from({ length: 13 }, (_, index) => <option key={index} value={index}>{index} 位小数</option>)}
                    </NativeSelect>
                </div>
            )}
            {["date", "datetime", "datetimeMinute"].includes(format) && (
                <NativeSelect aria-label="时区" size="sm" value={options.timeZone ?? "UTC"}
                    onChange={(e) => update({ timeZone: e.target.value as Column["timeZone"] })}>
                    {tableTimeZones.map((zone) => <option key={zone} value={zone}>{zone === "local" ? "本机时区" : zone}</option>)}
                </NativeSelect>
            )}
        </>
    )
}

type FormatEntry = {
    value: string
    label: string
    color: TableTone
    op: Operator
    row: boolean
    mode: "rule" | "map"
}

function useFormatDraft(column: Column, query: WorkspaceQuery, scripted: boolean | undefined, onSave: (patch: Patch) => void) {
    const [patch, setPatch] = useState<Patch>({})
    const [entry, setEntry] = useState<FormatEntry>({ value: "", label: "", color: "blue", op: "eq", row: false, mode: "map" })
    const { value, label, color, op, row, mode } = entry
    function change(changes: Partial<FormatEntry>) {
        setEntry(previous => ({ ...previous, ...changes }))
    }
    const [message, setMessage] = useState("")
    const current = { ...column, ...patch }
    const { format = "plain", dictionary = [], rules = [], ...options } = current
    function update(changes: Patch) {
        setPatch({ ...patch, ...changes })
        setMessage("")
    }
    function add() {
        if (mode === "map") {
            if (!label.trim() || !value) return setMessage("请填写原值和显示文字。")
            if (dictionary.some((item) => String(item.value) === value)) return setMessage("此原值已有映射，请先移除旧项。")
            if (dictionary.length >= 100) return setMessage("每列最多设置 100 项映射。")
            update({ dictionary: [...dictionary, { value, label: label.trim(), color }], format: format === "plain" ? "dictionary" : format })
        } else {
            if (rules.length >= 20) return setMessage("每列最多设置 20 条规则。")
            const noValue = op === "isEmpty" || op === "expired"
            if (!noValue && !value) return setMessage("请填写条件值。")
            if (op === "withinDays" && (!/^\d+$/.test(value) || Number(value) > 36500)) return setMessage("请填写 0 到 36500 之间的整数。")
            const condition = noValue ? { operator: op } : { operator: op, value: op === "withinDays" ? Number(value) : value }
            update({ rules: [...rules, { when: [condition], color, scope: row ? "row" : "cell" }] })
        }
        change({ value: "", label: "" })
    }
    function save() {
        if (value || label) return setMessage("还有未添加的内容，请先添加或清空。")
        if (patch.label !== undefined && !patch.label.trim()) return setMessage("标题不能只包含空格。")
        if (!compatibleScale(current) || !supportsColumnFormat(query, current)) {
            return setMessage("请为当前统计字段选择适用的显示格式和单位。")
        }
        onSave(scripted ? patch : { format, ...patch })
        setPatch({})
    }
    return {
        current, options, message, dirty: !!Object.keys(patch).length, update, save,
        entries: { entry, change, add, rules, dictionary, update },
    }
}

function FormatEntries({ entry, change, add, rules, dictionary, update }: ReturnType<typeof useFormatDraft>["entries"]) {
    const { value, label, color, op, row, mode } = entry
    return (
        <>
            <div className="flex gap-2">
                <Button size="sm" variant={mode === "map" ? "secondary" : "ghost"} onClick={() => change({ mode: "map" })}>字典映射</Button>
                <Button size="sm" variant={mode === "rule" ? "secondary" : "ghost"} onClick={() => change({ mode: "rule" })}>条件格式</Button>
            </div>
            {mode === "map" ? dictionary.map((item, index) => (
                <div key={index} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 wrap-anywhere">{String(item.value)} → {item.label} {item.color && colors[item.color]}</span>
                    <Button size="xs" variant="ghost" onClick={() => update({ dictionary: dictionary.filter((_, i) => i !== index) })}>移除</Button>
                </div>
            )) : rules.map((item, index) => (
                <div key={index} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 wrap-anywhere">{item.when.map((c) =>
                        [c.field, operators[c.operator as Operator] ?? c.operator, c.compareField ?? c.value ?? c.values?.join("、")]
                            .join(" ")).join(item.join === "or" ? " 或 " : " 且 ")} · {item.scope === "row" && "整行"}{colors[item.color]}</span>
                    <Button size="xs" variant="ghost" onClick={() => update({ rules: rules.filter((_, i) => i !== index) })}>移除</Button>
                </div>
            ))}
            {mode === "rule" && <div className="flex items-center justify-between">
                <NativeSelect aria-label="规则条件" size="sm" value={op} onChange={(e) => change({ op: e.target.value as Operator })}>
                    {Object.entries(operators).map(([id, text]) => <option value={id} key={id}>{text}</option>)}
                </NativeSelect>
                <label className="flex items-center gap-1"><input type="checkbox" checked={row} onChange={(e) => change({ row: e.target.checked })} />整行高亮</label>
            </div>}
            {(mode === "map" || !["isEmpty", "expired"].includes(op)) && (
                <Input aria-label="匹配原值" placeholder={mode === "map" ? "原值" : "条件值"} value={value} maxLength={400}
                    onChange={(e) => change({ value: e.target.value })} />
            )}
            {mode === "map" && <Input aria-label="显示文字" placeholder="显示文字" maxLength={120} value={label}
                onChange={(e) => change({ label: e.target.value })} />}
            <div className="flex items-center justify-between">
                <NativeSelect size="sm" aria-label="颜色" value={color} onChange={(e) => change({ color: e.target.value as TableTone })}>
                    {tableTones.map((tone) => <option key={tone} value={tone}>{colors[tone]}</option>)}
                </NativeSelect>
                <Button size="sm" variant="outline" onClick={add}>{mode === "map" ? "添加映射" : "添加规则"}</Button>
            </div>
        </>
    )
}

export function FormatSettings({ column, columns, query, result, formula, onSave, scripted }: {
    column: Column; query: WorkspaceQuery; result: BlockResult; onSave: (patch: Patch) => void
    columns: readonly Column[]
    formula?: DisplayFormulaTools
    scripted?: boolean
}) {
    const { current, options, message, dirty, update, save, entries } = useFormatDraft(column, query, scripted, onSave)
    return (
        <details className="col-span-2 min-w-0 border-t pt-2">
            <summary className="cursor-pointer py-1 font-medium">表头与格式</summary>
            <div className="mt-2 grid gap-2">
                <label>显示标题
                    <Input value={options.label ?? ""} maxLength={120} placeholder={column.field}
                        onChange={(event) => update({ label: event.target.value || undefined })} />
                </label>
                <label>表头分组<Input placeholder="可选" maxLength={80} value={options.group ?? ""}
                    onChange={(event) => update({ group: event.target.value })} /></label>
                <label>列说明<Input placeholder="悬停表头时显示" maxLength={240} value={options.hint ?? ""}
                    onChange={(event) => update({ hint: event.target.value })} /></label>
                {scripted ? (
                    <p className="text-muted-foreground">此列使用脚本显示。移除脚本后可调整原有格式和显示规则。</p>
                ) : <>
                    <FormatControls column={current} query={query} update={update} />
                    {!result.versionDisplay && <DisplayRuleSettings column={column} columns={columns} query={query} result={result} formula={formula}
                        onApply={(displayPlan) => onSave({ displayPlan })} />}
                    <FormatEntries {...entries} />
                </>}
                {message && <p role="alert" className="text-destructive">{message}</p>}
                <Button size="sm" disabled={!dirty} onClick={save}>保存列格式到工作台</Button>
            </div>
        </details>
    )
}
