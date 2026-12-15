import { useState } from "react"
import { Calculator, Minus, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import {
    computedColumnSchema, computedInputs, maxComputedColumns, validateComputedReferences, type ComputedColumn,
} from "@shared/schemas/workspace-blocks/computed"
import { decimal } from "../cells/scalar"

type Operation = ComputedColumn["operation"]
type Settings = {
    fields: readonly string[]
    columns?: readonly WorkspaceTableColumn[]
    computed?: readonly ComputedColumn[]
    onCommit?: (computed: ComputedColumn[]) => void
}

const operations = {
    add: "相加", subtract: "左侧减右侧", multiply: "相乘", divide: "左侧除以右侧", percent: "占比（左侧 ÷ 右侧）",
    dateDiff: "日期差（左侧减右侧，整天）", remainingDays: "剩余天数", elapsedDays: "已过天数", concat: "拼接文字", status: "条件状态",
} satisfies Record<Operation, string>
const comparisons = { eq: "等于", ne: "不等于", gt: "大于", gte: "大于或等于", lt: "小于", lte: "小于或等于", isEmpty: "为空", expired: "已过期" }

function Field({ title, name, labels, index = 0 }: { title: string; name: string; labels: Map<string, string>; index?: number }) {
    return (
        <label className="grid min-w-0 gap-1">
            {title}
            <NativeSelect name={name} aria-label={title} defaultValue={String(index % labels.size)} className="w-full">
                {Array.from(labels, ([key, label], i) => (
                    <option key={key} value={i}>{label === key ? key : label + " (" + key + ")"}</option>
                ))}
            </NativeSelect>
        </label>
    )
}

function StatusInputs() {
    const [operator, setOperator] = useState("eq")
    return (
        <>
            <label className="grid gap-1">判断条件
                <NativeSelect name="operator" value={operator} onChange={(event) => setOperator(event.target.value)} className="w-full">
                    {Object.entries(comparisons).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
                </NativeSelect>
            </label>
            {!["isEmpty", "expired"].includes(operator) && (
                <label className="grid gap-1">比较值
                    <Input name="value" maxLength={400} placeholder={["eq", "ne"].includes(operator) ? "按原值比较" : "请输入数字"} required />
                </label>
            )}
            <label className="grid gap-1">满足时显示<Input name="yes" maxLength={120} placeholder="例如 已达标" required /></label>
            <label className="grid gap-1">其他情况显示<Input name="no" maxLength={120} placeholder="例如 未达标" required /></label>
        </>
    )
}

function OperationInputs({ operation, labels }: { operation: Operation; labels: Map<string, string> }) {
    const [count, setCount] = useState(2)
    if (operation === "concat") {
        return (
            <>
                {Array.from({ length: count }, (_, i) => <Field key={i} title={"字段 " + (i + 1)} name="fields" labels={labels} index={i} />)}
                <div className="col-span-2 flex items-end gap-1">
                    <label className="grid flex-1 gap-1">分隔符<Input name="separator" maxLength={40} placeholder="留空直接拼接" /></label>
                    <Button type="button" variant="outline" size="icon" aria-label="减少字段" disabled={count <= 2} onClick={() => setCount(count - 1)}>
                        <Minus />
                    </Button>
                    <Button type="button" variant="outline" size="icon" aria-label="增加字段" disabled={count >= 8} onClick={() => setCount(count + 1)}>
                        <Plus />
                    </Button>
                </div>
            </>
        )
    }
    if (operation === "remainingDays" || operation === "elapsedDays" || operation === "status") {
        return (
            <>
                <Field title="来源字段" name="source" labels={labels} />
                {operation === "status" ? <StatusInputs /> : (
                    <p className="self-end text-xs text-muted-foreground">
                        {operation === "remainingDays" ? "不足一天按一天计。" : "仅统计完整天数。"}无时区按 UTC 处理。
                    </p>
                )}
            </>
        )
    }
    return (
        <>
            <Field title="左侧字段" name="left" labels={labels} />
            <Field title="右侧字段" name="right" labels={labels} index={1} />
            {operation !== "dateDiff" && (
                <label className="grid gap-1">小数位数
                    <Input name="precision" type="number" min={0} max={12}
                        placeholder={operation === "percent" ? "默认 2 位" : operation === "divide" ? "最多 8 位" : "保留原精度"} />
                </label>
            )}
        </>
    )
}

function inputValues(data: FormData, fields: readonly string[], operation: Operation) {
    const field = (key: string) => fields[Number(data.get(key))]
    if (operation === "status") {
        const value = data.get("value")
        return {
            source: field("source"), operator: data.get("operator"), yes: data.get("yes"), no: data.get("no"),
            ...(value !== null && { value }),
        }
    }
    if (operation === "concat") return { fields: data.getAll("fields").map((index) => fields[Number(index)]), separator: data.get("separator") }
    if (operation === "remainingDays" || operation === "elapsedDays") return { source: field("source") }
    const precision = data.get("precision")
    return { left: field("left"), right: field("right"), ...(precision && { precision: Number(precision) }) }
}

function SettingsForm({ fields, columns, computed = [], commit }: Settings & { commit: (columns: ComputedColumn[]) => void }) {
    const [operation, setOperation] = useState<Operation>("add")
    const [error, setError] = useState("")
    const titles = new Map(columns?.map(({ field, label }) => [field, label]))
    const labels = new Map(fields.map((field) => [field, titles.get(field) ?? field]))
    const limit = Math.min(maxComputedColumns, 100 - fields.length)

    function add(data: FormData) {
        let index = 1
        const used = new Set([...fields, ...computed.map((column) => column.field)])
        while (used.has("computed_" + index)) index++
        const candidate = { field: "computed_" + index, label: data.get("label"), operation, ...inputValues(data, fields, operation) }
        const parsed = computedColumnSchema.safeParse(candidate)
        if (!parsed.success) return setError("请填写列标题，并检查计算参数。")
        const column = parsed.data
        if (column.operation === "status" && ["gt", "gte", "lt", "lte"].includes(column.operator) && !decimal(column.value)) {
            return setError("进行大小比较时，请填写有效数字。")
        }
        if ([...labels.values(), ...computed.map((item) => item.label)].includes(column.label)) return setError("该列标题已存在，请更换标题。")
        const next = [...computed, column]
        if (!validateComputedReferences(next, fields)) return setError("可用字段已变化，请重新选择。")
        commit(next)
    }

    return (
        <>
            {computed.length > 0 && (
                <ul className="divide-y rounded-md border px-3">
                    {computed.map((column) => (
                        <li key={column.field} className="flex items-center gap-2 py-2">
                            <div className="min-w-0 flex-1 wrap-anywhere">
                                <p className="font-medium">{column.label}</p>
                                <p className="text-xs text-muted-foreground">
                                    {operations[column.operation]} · {computedInputs(column).map((field) => labels.get(field)).join("、")}
                                </p>
                            </div>
                            <Button
                                type="button" size="icon-sm" variant="ghost" aria-label={"移除计算列 " + column.label}
                                onClick={() => commit(computed.filter((item) => item.field !== column.field))}
                            ><Trash2 /></Button>
                        </li>
                    ))}
                </ul>
            )}
            {computed.length >= limit ? <p role="status">已达到列数上限。每张表最多 16 个计算列，合计最多 100 列。</p> : (
                <form className="grid grid-cols-2 gap-3 text-xs" onSubmit={(event) => {
                    event.preventDefault()
                    add(new FormData(event.currentTarget))
                }} onChange={() => setError("")}>
                    <label className="col-span-2 grid gap-1">列标题
                        <Input name="label" maxLength={120} required placeholder="给新列起个名字" />
                    </label>
                    <label className="col-span-2 grid gap-1">计算方式
                        <NativeSelect className="w-full" value={operation} onChange={(event) => setOperation(event.target.value as Operation)}>
                            {Object.entries(operations).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
                        </NativeSelect>
                    </label>
                    <OperationInputs key={operation} operation={operation} labels={labels} />
                    <div className="col-span-2 flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">缺值、格式错误或除零时显示 —</span>
                        <Button size="sm" type="submit">添加计算列</Button>
                    </div>
                    {error && <p role="alert" className="col-span-2 text-destructive">{error}</p>}
                </form>
            )}
        </>
    )
}

export function ComputedSettings(props: Settings) {
    const [open, setOpen] = useState(false)
    if (!props.onCommit) return null
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger render={<Button type="button" size="sm" variant="ghost" />}><Calculator aria-hidden />计算列</DialogTrigger>
            <DialogContent className="max-h-[85dvh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>计算列</DialogTitle>
                    <DialogDescription>按每行原始值计算，仅供展示。不能用于筛选或排序。添加或移除后自动保存。</DialogDescription>
                </DialogHeader>
                {open && <SettingsForm {...props} commit={(columns) => {
                    props.onCommit?.(columns)
                    setOpen(false)
                }} />}
            </DialogContent>
        </Dialog>
    )
}
