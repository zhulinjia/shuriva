import { useRef, useState, type Ref } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowDown, ArrowUp } from "lucide-react"
import type { RecordForm } from "@shared/schemas/database"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { getDatasourceSchema } from "@/services/api/datasources"
import { Button } from "@/components/ui/button"
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { schemaQueryKey } from "../queries"
import { FieldInput } from "./database/record-actions"
import { insertChoices, moveInsertField, type InsertField } from "./insert-fields"
import type { ComponentChange } from "./component-management"

type Props = {
    mode: "form" | "button" | "records"
    query: WorkspaceQuery
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    onDone: (change?: ComponentChange) => void
}
type Binding = Exclude<ReturnType<typeof insertChoices>, string>
type Entry = RecordForm["updateEntry"]

const inputs = {
    text: "文本", textarea: "多行", number: "数字", date: "日期", boolean: "是非",
}

function FormPreview({ fields, title }: { fields: InsertField[]; title: string }) {
    return <section aria-label="表单预览" className="min-w-0 rounded-lg bg-muted/50 p-3 md:overflow-y-auto">
        <h3 className="font-medium">{title}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{fields.length ?
            "共 " + fields.length + " 项，* 表示必填。预览不可提交。" : "选择字段后可预览表单。"}</p>
        <fieldset disabled className="mt-3 grid min-w-0 gap-3">
            {fields.map((field, index) => <FieldInput key={field.field} name={String(index)} field={field} batch={false} />)}
        </fieldset>
    </section>
}

function RecordFields({ choices, selected, setSelected, first, missing }: {
    choices: Binding["choices"]; selected: InsertField[]; setSelected: (fields: InsertField[]) => void
    first: Ref<HTMLInputElement>; missing: string
}) {
    return <>
        <div className="flex flex-wrap gap-x-4 gap-y-2 py-3">
            {choices.map(({ field, label }, index) => (
                <label key={field} className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
                    <input type="checkbox" ref={index === 0 ? first : undefined}
                        checked={selected.some(item => item.field === field)}
                        onChange={event => {
                            setSelected(event.target.checked ? [...selected, { field, label, input: "text" }] :
                                selected.filter(item => item.field !== field))
                        }} />
                    {label ?? field}
                </label>
            ))}
        </div>
        {missing && <p role="alert" className="text-destructive">{missing}</p>}
        {selected.map((item, index) => {
            const { field } = item
            const choice = choices.find(c => c.field === field)!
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
    </>
}

function OperationOptions({ table, insert, setInsert, entry, setEntry, canEdit }: {
    table: Props["table"]; insert: boolean; setInsert: (insert: boolean) => void
    entry: Entry; setEntry: (entry: Entry) => void; canEdit: boolean
}) {
    return <fieldset className="mb-3 grid min-w-0 gap-2 border-b pb-3">
        <legend className="mb-2 font-medium">操作入口</legend>
        <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={insert} onChange={event => setInsert(event.target.checked)} />
            在工具栏显示新增记录
        </label>
        <label className="flex flex-wrap items-center gap-2">编辑记录
            <NativeSelect aria-label="编辑入口" value={entry ?? ""} disabled={!canEdit}
                onChange={event => setEntry((event.target.value || undefined) as Entry)}>
                <option value="">关闭编辑</option>
                <option value="row">仅行内或卡片 · 单条</option>
                <option value="toolbar">仅工具栏 · 可批量</option>
                <option value="both">行内和工具栏 · 可批量</option>
            </NativeSelect>
        </label>
        {!canEdit && <p className="text-xs text-muted-foreground">{table.period ?
            "已设置统计时段，暂不支持编辑记录。" : "查询缺少可编辑的非主键字段。"}</p>}
        {entry && entry !== "toolbar" && table.recordView && !["cards", "list"].includes(table.recordView.kind) &&
            <p className="text-xs text-muted-foreground">当前视图请切换到表格后使用行内编辑。</p>}
        {entry && entry !== "row" && table.form?.updateEntry === "row" &&
            <p className="text-xs text-warning">原先仅可单条编辑，应用后可通过工具栏提交批量修改。</p>}
        {table.form?.operations.includes("delete") && <p className="text-xs text-muted-foreground">保留原有删除入口。</p>}
        {insert && entry && <p className="text-xs text-warning">新增和编辑共用以下字段与输入设置，主键仅在新增时填写。</p>}
    </fieldset>
}

function FieldPicker({ binding, mode, table, onDone }: Omit<Props, "query"> & { binding: Binding }) {
    const { keyField, choices } = binding
    const records = mode === "records"
    const form = table.form
    const editable = choices.filter(item => item.field !== keyField)
    const canEdit = !table.period && !!editable.length
    const [insert, setInsert] = useState(!records || (form ? form.operations.includes("insert") : !canEdit))
    const [entry, setEntry] = useState<Entry>(records && !form && canEdit ? "row" : records ? form?.updateEntry : undefined)
    const [selected, setSelected] = useState<InsertField[]>(() => {
        if (form?.keyField !== keyField || !form.operations.includes("insert") && !(records && form.updateEntry)) return []
        return form.fields.filter(f => choices.some(c => c.field === f.field))
    })
    const first = useRef<HTMLInputElement>(null)
    const [missing, setMissing] = useState("")
    const visible = insert ? selected : selected.filter(f => f.field !== keyField)
    const fields = visible.map(({ label, ...item }) => label?.trim() ? { ...item, label: label.trim() } : item)
    const removing = !insert && !entry
    const hasActions = form && (form.operations.includes("insert") || form.operations.includes("update"))
    const unavailable = records && hasActions && form.fields.some(f => !choices.some(choice => choice.field === f.field))
    const previewTitle = records ? (insert ? "新增表单预览" : "编辑表单预览") :
        (mode === "button" ? "按钮弹窗预览" : "独立表单预览")
    function apply() {
        if (!removing && (!fields.length || entry && !fields.some(item => item.field !== keyField))) {
            setMissing(entry ? "请至少选择一个可编辑的非主键字段。" : "请至少选择一个字段。")
            first.current?.focus()
            return
        }
        onDone(mode === "records" ? { action: "recordActions", insert, updateEntry: entry, fields } :
            { action: "insert", form: { standalone: mode, keyField, operations: ["insert"], fields } })
    }
    return <>
        <div className="grid min-h-0 gap-4 overflow-y-auto md:grid-cols-[3fr_2fr]">
            <div className="min-w-0 px-1 md:overflow-y-auto">
                {records && <OperationOptions table={table} insert={insert} canEdit={canEdit} entry={entry}
                    setInsert={next => { setMissing(""); setInsert(next) }} setEntry={next => { setMissing(""); setEntry(next) }} />}
                {!removing && <>
                    {unavailable && <p role="alert" className="mb-2 text-xs text-destructive">
                        部分原表单字段不可用。请先核对来源权限及字段，或关闭新增和编辑入口。
                    </p>}
                    <p className="text-xs text-muted-foreground wrap-anywhere">
                        主键 {keyField} · {insert ? "自动生成的字段请留空。" : "主键仅用于定位。"}按数据库原值填写，显示换算不用于写入。
                    </p>
                    {entry && <p className="mt-1 text-xs text-muted-foreground">单条编辑需要显示所选原始字段，不能用替换文本或脚本结果预填。</p>}
                    <RecordFields choices={insert ? choices : editable} selected={visible} first={first} missing={missing}
                        setSelected={next => {
                            setMissing("")
                            setSelected(insert ? next : [...selected.filter(item => item.field === keyField), ...next])
                        }} />
                </>}
            </div>
            {removing ? <p className="text-sm text-muted-foreground">{hasActions ?
                "应用布局后将移除本表的新增和编辑入口，不会删除业务记录。" : "请选择要启用的操作。"}</p> :
                <FormPreview fields={fields} title={previewTitle} />}
        </div>
        <DialogFooter>
            <Button variant="outline" onClick={() => onDone()}>取消</Button>
            <Button onClick={apply} disabled={removing ? !hasActions : unavailable}>{records ? "应用到布局" : "添加到布局"}</Button>
        </DialogFooter>
    </>
}

export default function RecordSetup(props: Props) {
    const id = props.query.datasourceId
    const schema = useQuery({
        queryKey: schemaQueryKey(id), queryFn: ({ signal }) => getDatasourceSchema(id, signal),
        refetchOnMount: "always", retry: false,
    })
    const selection = schema.isFetching ? "正在核对可填写字段…" : schema.isError || !schema.data ?
        "暂时无法核对来源结构，请稍后重试。" : insertChoices(schema.data, props.query, props.table)
    return (
        <DialogContent className="max-h-[86dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-[min(52rem,calc(100%-2rem))]">
            <DialogHeader>
                <DialogTitle>{props.mode === "records" ? "设置记录操作" : "选择新增字段"}</DialogTitle>
                <DialogDescription className="wrap-anywhere">绑定「{props.query.table}」，新增不沿用列表筛选。提交前需取得写入授权并逐次确认。</DialogDescription>
            </DialogHeader>
            {typeof selection === "string" ? <div className="overflow-y-auto">
                <p role="status">{selection}</p>
                {!schema.isFetching && <Button className="mt-2" variant="outline" onClick={() => void schema.refetch()}>重新读取</Button>}
            </div> : <FieldPicker {...props} binding={selection} />}
        </DialogContent>
    )
}
