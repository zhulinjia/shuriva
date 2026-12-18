import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { canRead, fieldPolicy, tablePolicy } from "@shared/schemas/source-access"
import type { RecordForm } from "@shared/schemas/database"
import type { DatasourceSchema } from "@shared/schemas/datasource-metadata"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { getDatasourceSchema } from "@/services/api/datasources"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { schemaQueryKey } from "../queries"

type Field = RecordForm["fields"][number]
type Props = {
    standalone: "form" | "button"
    query: WorkspaceQuery
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    onDone: (form?: RecordForm) => void
}

function choices(schema: DatasourceSchema, { query, table }: Props) {
    const target = schema.tables.find(t => t.name === query.table)
    const policy = tablePolicy(schema.preferences.access, query.table)
    const keys = target?.columns.filter(c => c.primaryKeyPosition) ?? []
    const key = keys.length === 1 && keys[0]
    if (schema.fileRevision || target?.kind !== "table" || policy?.insert === false) {
        return "此来源或表不支持申请新增，请检查数据源设置。"
    }
    if (!key || !query.fields.includes(key.name)) return "表格需要包含数据库的单列主键。请先核对查询字段。"
    const fields: Field[] = []
    for (const column of target.columns) {
        const field = column.name
        const rule = fieldPolicy(policy, field)
        if (!query.fields.includes(field) || column.generated || !canRead(policy, rule) || rule?.mask || rule?.write === false) continue
        const label = table.columns?.find(c => c.field === field)?.label
        fields.push({ field, label, input: "text" })
    }
    return fields.length ? { keyField: key.name, fields } : "当前查询没有可填写字段。"
}

function FieldPicker({ binding, standalone, onDone }: Pick<Props, "standalone" | "onDone"> & {
    binding: Pick<RecordForm, "keyField" | "fields">
}) {
    const [selected, setSelected] = useState<Field[]>([])
    const update = (field: Field) => setSelected(selected.map(item => item.field === field.field ? field : item))
    return <>
        <div className="min-h-0 overflow-y-auto">
            <p className="mb-2 text-xs text-muted-foreground">主键 {binding.keyField} · 自动生成的字段请留空。</p>
            {binding.fields.map(field => {
                const item = selected.find(entry => field.field === entry.field)
                const name = field.label || field.field
                return <div className="flex items-center gap-2 border-b py-2 text-sm" key={field.field}>
                    <label className="flex min-w-0 flex-1 items-center gap-2 wrap-anywhere">
                        <input type="checkbox" checked={!!item} onChange={e => setSelected(e.target.checked
                            ? [...selected, field] : selected.filter(f => f.field !== field.field))} />
                        {name}
                    </label>
                    {item && <>
                        <NativeSelect aria-label={name + "输入方式"} size="sm" value={item.input}
                            onChange={e => update({ ...item, input: e.target.value as Field["input"] })}>
                            <option value="text">文本</option><option value="textarea">多行</option>
                            <option value="number">数字</option><option value="date">日期</option><option value="boolean">是非</option>
                        </NativeSelect>
                        <label className="flex gap-1"><input type="checkbox" aria-label={name + "必填"}
                            checked={!!item.required} onChange={e => update({ ...item, required: e.target.checked })} />必填</label>
                    </>}
                </div>
            })}
        </div>
        <DialogFooter>
            <Button variant="outline" onClick={() => onDone()}>取消</Button>
            <Button disabled={!selected.length} onClick={() => onDone({
                standalone, keyField: binding.keyField, operations: ["insert"], fields: selected,
            })}>添加到布局</Button>
        </DialogFooter>
    </>
}

export function InsertSetup(props: Props) {
    const id = props.query.datasourceId
    const schema = useQuery({ queryKey: schemaQueryKey(id), queryFn: ({ signal }) => getDatasourceSchema(id, signal), retry: false })
    const selection = schema.isError ? "暂时无法核对来源结构，请稍后重试。" :
        schema.data && !schema.isFetching ? choices(schema.data, props) : "正在核对可填写字段…"
    return <Dialog open onOpenChange={open => { if (!open) props.onDone() }}>
        <DialogContent className="max-h-[86dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
            <DialogHeader>
                <DialogTitle>选择新增字段</DialogTitle>
                <DialogDescription>绑定「{props.query.table}」。不沿用列表筛选。实际提交需已有写入权限并逐次确认。</DialogDescription>
            </DialogHeader>
            {typeof selection === "string" ? <p role="status" className="text-sm">{selection}</p> :
                <FieldPicker {...props} binding={selection} />}
        </DialogContent>
    </Dialog>
}
