import { useState } from "react"
import { rowScopeType } from "@shared/row-scope"
import { canRead, rowScopeSchema, type TableAccess } from "@shared/schemas/source-access"
import { Input } from "@/components/ui/input"
import { PolicyDrawer } from "./field-settings"
import { changeTable, operations, writeSummary } from "./field-permission-model"
import { selectStyle, type TableSettings } from "./source-settings-types"

type Props = Pick<TableSettings, "table" | "change"> & {
    exportBlocked: boolean; writable: boolean
    rule: TableAccess; configured: boolean; version: string; close: () => void
}

function useRowRestriction({ rule, table }: Pick<Props, "rule" | "table">) {
    const [limited, setLimited] = useState(!!rule.row)
    const [field, setField] = useState(rule.row?.field ?? "")
    const saved = table.columns.find(c => c.name === rule.row?.field)
    const incompatible = !!rule.row && !!saved && rowScopeType(saved.type) !== (typeof rule.row.value === "number" ? "integer" : "text")
    // Never coerce a stale saved predicate when only another permission changed.
    const originalValue = incompatible ? "" : String(rule.row?.value ?? "")
    const [value, setValue] = useState(originalValue)
    const [touched, setTouched] = useState(false)
    const fields = table.columns.filter(c => !c.generated && rowScopeType(c.type))
    const selected = fields.find(c => c.name === field)
    const integer = !!selected && rowScopeType(selected.type) === "integer"
    const parsed = limited && selected && rowScopeSchema.safeParse({
        field, value: integer ? (/^-?\d+$/.test(value) ? Number(value) : NaN) : value,
    })
    const row = parsed && parsed.success ? parsed.data : undefined
    const invalid = limited && !row
    const changed = row?.field !== rule.row?.field || row?.value !== rule.row?.value
    function chooseField(name: string) {
        setField(name)
        setValue(name === rule.row?.field ? originalValue : "")
        setTouched(false)
    }
    return { limited, setLimited, field, chooseField, incompatible, value, setValue, touched, setTouched,
        fields, selected, integer, row, invalid, changed }
}

function RowRestriction({ state, rule }: { state: ReturnType<typeof useRowRestriction>; rule: TableAccess }) {
    const { limited, setLimited, field, chooseField, incompatible, value, setValue, touched, setTouched,
        fields, selected, integer, invalid, changed } = state
    return <div className="space-y-2">
        <label className="grid gap-2 font-medium">行范围
            <select className={selectStyle} aria-label="行范围" value={limited ? "limited" : "all"}
                onChange={event => setLimited(event.target.value === "limited")}>
                <option value="all">全部行</option>
                <option value="limited" disabled={!fields.length}>按字段限定</option>
            </select>
        </label>
        {limited && <>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                <select aria-label="行范围字段" className={selectStyle} value={field} onChange={e => chooseField(e.target.value)}>
                    <option value="" disabled>选择字段</option>
                    {fields.map(c => <option key={c.name}>{c.name}</option>)}
                </select>
                <span className="text-xs text-muted-foreground">等于</span>
                <Input aria-label="限定值" value={value} maxLength={1000} disabled={!selected}
                    placeholder={integer ? "输入整数" : "输入准确的值"}
                    onChange={e => setValue(e.target.value)} onBlur={() => setTouched(true)} />
            </div>
            {!selected && field ? <p role="alert" className="text-xs text-warning">原字段不可用，请重新选择。</p>
                : incompatible && field === rule.row?.field && !value ?
                    <p role="alert" className="text-xs text-warning">字段类型已变更。请重新填写限定值。</p>
                : invalid && (touched || value) ? <p role="alert" className="text-xs text-destructive">
                    {integer ? "请输入有效的安全整数。" : "请填写准确的限定值。"}</p>
                : <p className="text-xs text-muted-foreground">仅可访问与这个值完全匹配的记录。</p>}
        </>}
        {changed && rule.row && !invalid && <p className="text-xs text-warning">
            {limited ? "将替换原有行范围。" : "将取消原有行限制，允许访问全部行。"}
        </p>}
    </div>
}

export function TablePermissionSettings({ table, change, writable, exportBlocked, rule, configured, version, close }: Props) {
    const [patch, setPatch] = useState<Partial<TableAccess>>({})
    const draft = { ...rule, ...patch }
    const restriction = useRowRestriction({ rule, table })
    const { row, invalid, changed } = restriction
    const partitioned = !!table.partitioned
    const otherChanges = changed || Object.keys(patch).some(key => key !== "read" && key !== "visible")
    const canOpen = (access: TableAccess, active: boolean) => canRead(access) && (!active || (!partitioned &&
        (table.kind === "table" || (table.kind === "view" && access.read === true))))
    const dirty = otherChanges || canOpen(draft, configured) !== canOpen(rule, configured)
    const readable = canOpen(draft, configured || dirty)
    function toggle(key: "read" | "export" | typeof operations[number][0], checked: boolean) {
        const original = key === "read" ? canOpen(rule, configured || otherChanges) : rule[key] !== false
        const next = { ...patch }
        if (checked === original) delete next[key]
        else next[key] = checked
        if (key === "read") {
            if (checked && rule.visible === false) next.visible = true
            else delete next.visible
        }
        setPatch(next)
    }
    function apply() {
        if (invalid || !dirty) return
        change(previous => ({
            ...previous, access: changeTable(previous.access, table.name, { ...patch, ...(changed && { row }) }),
        }))
        close()
    }
    return <PolicyDrawer title={"高级设置 · " + table.name} description="应用到草稿，保存更改后生效。"
        version={version} close={close} apply={apply} disabled={invalid || !dirty}>
        <div className="space-y-2">
            <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" className="size-4 accent-primary" aria-label="允许读取此表"
                    checked={readable} disabled={(configured || otherChanges) && (partitioned || table.kind === "unknown")}
                    onChange={e => toggle("read", e.target.checked)} />
                允许读取此表
            </label>
            {!configured && dirty && <p className="text-xs leading-5 text-warning">首次设置权限后，此数据源的视图和生成列需单独授权，分区父表暂停读取。</p>}
            {partitioned ? <p className="text-xs text-warning">设置权限后请直接使用已授权的分区，分区父表将暂停读取。</p>
                : table.kind === "view" && draft.read !== true ?
                    <p className="text-xs text-warning">启用权限后需单独授权此视图。请先核对依赖字段。</p>
                    : !readable && <p className="text-xs text-muted-foreground">已暂停访问，原有字段和行范围设置会保留。</p>}
        </div>
        <RowRestriction rule={rule} state={restriction} />
        <label className="flex items-start gap-2 border-t pt-4">
            <input type="checkbox" className="mt-0.5 size-4 accent-primary" aria-label="允许导出"
                checked={draft.export !== false} disabled={exportBlocked}
                onChange={e => toggle("export", e.target.checked)} />
            <span>允许导出<span className="block text-xs leading-5 text-muted-foreground">
                {exportBlocked ? "已在数据源默认权限中禁止导出。" : "仍受字段权限和导出授权限制。"}
            </span></span>
        </label>
        {writable && <details className="border-t pt-4">
            <summary className="cursor-pointer font-medium">写入申请
                <span className="ml-2 text-xs font-normal text-muted-foreground">{writeSummary(draft)}</span>
            </summary>
            <p className="my-2 text-xs leading-5 text-muted-foreground">勾选后仅允许发起申请，每次执行仍需单独授权。</p>
            <div className="flex flex-wrap gap-3">
                {operations.map(([key, label]) => <label key={key} className="flex items-center gap-2">
                    <input type="checkbox" className="size-4 accent-primary" checked={draft[key] !== false}
                        aria-label={"允许申请" + label} onChange={e => toggle(key, e.target.checked)} />{label}
                </label>)}
            </div>
        </details>}
    </PolicyDrawer>
}
