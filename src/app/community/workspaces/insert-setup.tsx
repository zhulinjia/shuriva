import { useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowDown, ArrowUp } from "lucide-react"
import type { RecordForm } from "@shared/schemas/database"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { getDatasourceSchema } from "@/services/api/datasources"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { schemaQueryKey } from "../queries"
import { FieldInput } from "./database/record-actions"
import { insertChoices, moveInsertField, type InsertField } from "./insert-fields"

type Props = {
    standalone: "form" | "button"
    query: WorkspaceQuery
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    onDone: (form?: RecordForm) => void
}

const inputs = {
    text: "文本", textarea: "多行", number: "数字", date: "日期", boolean: "是非",
}

function FormPreview({ fields, standalone }: { fields: InsertField[]; standalone: Props["standalone"] }) {
    return <section aria-label="表单预览" className="min-w-0 rounded-lg bg-muted/50 p-3 md:overflow-y-auto">
        <h3 className="font-medium">{standalone === "button" ? "按钮弹窗预览" : "独立表单预览"}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{fields.length ?
            "共 " + fields.length + " 项，* 表示必填。预览不可提交。" : "选择字段后可预览表单。"}</p>
        <fieldset disabled className="mt-3 grid min-w-0 gap-3">
            {fields.map((field, index) => <FieldInput key={field.field} name={String(index)} field={field} batch={false} />)}
        </fieldset>
    </section>
}

function FieldPicker({ binding, standalone, table, onDone }: Pick<Props, "table" | "standalone" | "onDone"> & {
    binding: Exclude<ReturnType<typeof insertChoices>, string>
}) {
    const [selected, setSelected] = useState<InsertField[]>(() => {
        const form = table.form
        if (form?.keyField !== binding.keyField || !form.operations.includes("insert")) return []
        return form.fields.filter(f => binding.choices.some(c => c.field === f.field))
    })
    const first = useRef<HTMLInputElement>(null)
    const [missing, setMissing] = useState(false)
    const fields = selected.map(item => ({ ...item, label: item.label?.trim() || undefined }))
    function add() {
        if (!fields.length) {
            setMissing(true)
            first.current?.focus()
            return
        }
        onDone({ standalone, keyField: binding.keyField, operations: ["insert"], fields })
    }
    return <>
        <div className="grid min-h-0 gap-4 overflow-y-auto md:grid-cols-[3fr_2fr]">
            <div className="min-w-0 px-1 md:overflow-y-auto">
                <p className="text-xs text-muted-foreground wrap-anywhere">主键 {binding.keyField} · 自动生成的字段请留空。按数据库原值填写，显示换算不用于写入。</p>
                <div className="flex flex-wrap gap-x-4 gap-y-2 py-3">
                    {binding.choices.map(({ field, label }, index) => (
                        <label key={field} className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
                            <input type="checkbox" ref={index === 0 ? first : undefined}
                                checked={selected.some(item => item.field === field)}
                                onChange={event => {
                                    setMissing(false)
                                    setSelected(event.target.checked ? [...selected, { field, label, input: "text" }] :
                                        selected.filter(item => item.field !== field))
                                }} />
                            {label ?? field}
                        </label>
                    ))}
                </div>
                {missing && <p role="alert" className="text-destructive">请至少选择一个字段。</p>}
                {selected.map((item, index) => {
                    const { field } = item
                    const choice = binding.choices.find(c => c.field === field)!
                    const name = choice.label ?? field
                    const update = (patch: Partial<InsertField>) => setSelected(selected.with(index, { ...item, ...patch }))
                    return <div key={field} className="grid gap-2 border-t py-3">
                        <div className="flex items-center gap-1">
                            <span className="min-w-0 flex-1 wrap-anywhere">{index + 1}. {field}
                                <span className="ml-2 text-xs text-muted-foreground">{choice.type}</span>
                            </span>
                            <Button variant="ghost" size="icon-sm" disabled={index === 0} aria-label={"上移 " + field}
                                onClick={() => setSelected(moveInsertField(selected, index, -1))}><ArrowUp /></Button>
                            <Button variant="ghost" size="icon-sm" disabled={index === selected.length - 1} aria-label={"下移 " + field}
                                onClick={() => setSelected(moveInsertField(selected, index, 1))}><ArrowDown /></Button>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <label className="flex min-w-0 flex-1 basis-40 items-center gap-2">
                                <span className="shrink-0">标签</span>
                                <Input aria-label={field + "标签"} maxLength={120} value={item.label ?? ""} placeholder={field}
                                    onChange={event => update({ label: event.target.value })} />
                            </label>
                            <NativeSelect aria-label={name + "输入方式"} value={item.input ?? "text"}
                                onChange={event => update({ input: event.target.value as InsertField["input"] })}>
                                {Object.entries(inputs).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                            </NativeSelect>
                            <label className="flex gap-1"><input type="checkbox" aria-label={name + "必填"}
                                checked={!!item.required} onChange={event => update({ required: event.target.checked })} />必填</label>
                        </div>
                        {choice.hint && <p className="text-xs text-muted-foreground">{choice.hint}</p>}
                    </div>
                })}
            </div>
            <FormPreview fields={fields} standalone={standalone} />
        </div>
        <DialogFooter>
            <Button variant="outline" onClick={() => onDone()}>取消</Button>
            <Button onClick={add}>添加到布局</Button>
        </DialogFooter>
    </>
}

export function InsertSetup(props: Props) {
    const id = props.query.datasourceId
    const schema = useQuery({
        queryKey: schemaQueryKey(id), queryFn: ({ signal }) => getDatasourceSchema(id, signal),
        refetchOnMount: "always", retry: false,
    })
    const selection = schema.isFetching ? "正在核对可填写字段…" : schema.isError || !schema.data ?
        "暂时无法核对来源结构，请稍后重试。" : insertChoices(schema.data, props.query, props.table)
    return <Dialog open onOpenChange={open => { if (!open) props.onDone() }}>
        <DialogContent className="max-h-[86dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[min(52rem,calc(100%-2rem))]">
            <DialogHeader>
                <DialogTitle>选择新增字段</DialogTitle>
                <DialogDescription className="wrap-anywhere">绑定「{props.query.table}」，不沿用列表筛选。提交前需取得写入授权并逐次确认。</DialogDescription>
            </DialogHeader>
            {typeof selection === "string" ? <div className="overflow-y-auto">
                <p role="status">{selection}</p>
                {!schema.isFetching && <Button className="mt-2" variant="outline" onClick={() => void schema.refetch()}>重新读取</Button>}
            </div> : <FieldPicker {...props} binding={selection} />}
        </DialogContent>
    </Dialog>
}
