import { useState } from "react"
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import type { ComponentChange } from "./component-management"
import { configuredView, inspectLayout, layoutChoices, recordLayoutDraft, type LayoutDraft, type Section } from "./record-layout-editor"

type Props = {
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    query: WorkspaceQuery
    done: (change?: ComponentChange) => void
}
type Options = { labels: Map<string, string>; used: Set<string> }

function FieldSelect({ name, options, value = "", change }: {
    name: string; options: Options; value?: string; change: (field: string) => void
}) {
    return <NativeSelect className="w-full min-w-0" aria-label={name} value={value}
        onChange={event => change(event.target.value)}>
        <option value="">{name === "主标题" ? "请选择" : name === "副标题" || name === "状态" ? "不显示" : name}</option>
        {value && !options.labels.has(value) && <option value={value}>{value}（已隐藏）</option>}
        {Array.from(options.labels, ([field, label]) =>
            <option key={field} value={field} disabled={field !== value && options.used.has(field)}>{label}</option>)}
    </NativeSelect>
}

function OrderButtons<T>({ name, items, index, change }: {
    name: string; items: T[]; index: number; change: (items: T[]) => void
}) {
    function move(to: number) {
        change(items.with(index, items[to]!).with(to, items[index]!))
    }
    return <span className="flex">
        <Button variant="ghost" size="icon-sm" aria-label={"上移" + name}
            disabled={!index} onClick={() => move(index - 1)}><ArrowUp /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={"下移" + name}
            disabled={index === items.length - 1} onClick={() => move(index + 1)}><ArrowDown /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={"移除" + name}
            onClick={() => change(items.filter((_, i) => i !== index))}><X /></Button>
    </span>
}

function FieldSequence({ name, options, fields, change, max }: {
    name: string; options: Options; fields: string[]; change: (fields: string[]) => void; max: number
}) {
    return <div className="grid min-w-0 gap-1">
        {fields.map((field, index) => <div className="flex min-w-0 items-center gap-2" key={field}>
            <span className="min-w-0 flex-1 text-label wrap-anywhere">{options.labels.get(field) ?? field + "（已隐藏）"}</span>
            <OrderButtons name={field} items={fields} index={index} change={change} />
        </div>)}
        {fields.length < max && <FieldSelect name={name} options={options} change={field => {
            if (field) change([...fields, field])
        }} />}
    </div>
}

function Sections({ options, sections, change }: { options: Options; sections: Section[]; change: (sections: Section[]) => void }) {
    return <div className="grid min-w-0 gap-2">
        {sections.map((section, index) => {
            const name = "分组 " + (index + 1)
            const patch = (value: Partial<Section>) => change(sections.with(index, { ...section, ...value }))
            return <div className="grid min-w-0 gap-2 rounded-lg border p-2" key={index}>
                <div className="flex flex-wrap items-center gap-1">
                    <Input aria-label={name + " 名称"} className="min-w-0 flex-1 basis-32" maxLength={120}
                        value={section.title} placeholder="分组名称" onChange={e => patch({ title: e.target.value })} />
                    <NativeSelect aria-label={name + " 列数"} value={section.columns}
                        onChange={e => patch({ columns: Number(e.target.value) as Section["columns"] })}>
                        {[1, 2, 3].map(n => <option key={n} value={n}>{n} 列</option>)}
                    </NativeSelect>
                    <OrderButtons name={name} items={sections} index={index} change={change} />
                </div>
                <FieldSequence name={name + " 添加字段"} options={options} fields={section.fields}
                    change={fields => patch({ fields })} max={100} />
            </div>
        })}
        {sections.length < 20 && <Button variant="outline" size="sm" className="justify-self-start"
            onClick={() => change([...sections, { title: "", columns: 2, fields: [] }])}><Plus />添加分组</Button>}
    </div>
}

function LayoutFields({ draft, patch, options }: {
    draft: LayoutDraft; patch: (changes: Partial<LayoutDraft>) => void; options: Options
}) {
    return <>
        <div className="grid min-w-0 gap-2 sm:grid-cols-3">
            {([["主标题", "titleField"], ["副标题", "subtitleField"], ["状态", "statusField"]] as const).map(([name, key]) =>
                <label key={key} className="grid min-w-0 gap-1 text-label">{name}
                    <FieldSelect name={name} options={options} value={draft[key]} change={field => patch({ [key]: field })} />
                </label>)}
        </div>
        <section className="grid min-w-0 gap-1 border-t pt-3">
            <h3 className="font-medium">重点展示 <span className="text-caption text-muted-foreground">{draft.emphasis.length} / 4</span></h3>
            <FieldSequence name="添加重点字段" options={options} fields={draft.emphasis}
                change={emphasis => patch({ emphasis })} max={4} />
        </section>
        <section className="grid min-w-0 gap-2 border-t pt-3">
            <label className="flex items-center gap-2 font-medium">
                <input type="checkbox" checked={draft.custom} onChange={e => patch({ custom: e.target.checked })} />
                自定义信息分组
            </label>
            <p className="text-xs text-muted-foreground">{draft.custom ?
                "仅展示已选字段。不添加分组时只显示标题区和重点字段。" :
                "其余可见字段沿用表格的分组和顺序。应用后不保留自定义分组。"}</p>
            {draft.custom && <Sections options={options} sections={draft.sections} change={sections => patch({ sections })} />}
        </section>
    </>
}

export default function RecordLayoutSetup({ table, query, done }: Props) {
    const [draft, update] = useState(() => recordLayoutDraft(table, query))
    const patch = (changes: Partial<LayoutDraft>) => update({ ...draft, ...changes })
    const labels = new Map(layoutChoices(table, query).map(({ field, label }) => [field,
        label && label !== field ? label + " · " + field : field]))
    const view = configuredView(draft)
    const { used, shown, blocked, error } = inspectLayout(table, view, [...labels.keys()])
    const [attempted, setAttempted] = useState(false)
    function apply() {
        if (error) setAttempted(true)
        else done({ action: "recordLayout", view })
    }
    return (
        <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
            <DialogHeader className="pr-6">
                <DialogTitle>调整记录展示</DialogTitle>
                <DialogDescription className="wrap-anywhere">「{table.title}」沿用原查询、列格式和记录操作。每个字段只能选一次。</DialogDescription>
            </DialogHeader>
            <div className="grid min-h-0 grid-cols-1 gap-3 overflow-y-auto overscroll-contain p-1">
                <label className="flex items-center gap-3 font-medium">展示方式
                    <NativeSelect aria-label="展示方式" value={draft.kind}
                        onChange={e => patch({ kind: e.target.value as LayoutDraft["kind"] })}>
                        <option value="table">表格</option>
                        <option value="list">列表</option>
                        <option value="cards">卡片</option>
                    </NativeSelect>
                </label>
                {view ? <LayoutFields draft={draft} patch={patch} options={{ labels, used }} /> :
                    <p className="text-label text-muted-foreground">{table.recordView ?
                        "应用后将清除列表或卡片布局。若只想临时查看表格，请使用组件上的切换按钮。" :
                        "选择列表或卡片以设置标题、重点字段和信息分组。"}</p>}
            </div>
            <DialogFooter className="flex-row flex-wrap items-center justify-end">
                {attempted && error ? <p role="alert" className="basis-full text-xs text-destructive">{error}</p> :
                    !error && !!blocked.length && <p className="basis-full text-xs text-warning wrap-anywhere" role="status">
                        单条编辑无法预填，请展示原始字段「{blocked.slice(0, 3).join("、")}」{blocked.length > 3 && "等"}。
                    </p>}
                {view && !error && <span className="mr-auto text-xs text-muted-foreground">展示 {shown.size} / {labels.size} 个可见字段</span>}
                <Button variant="outline" onClick={() => done()}>取消</Button>
                <Button disabled={!view && !table.recordView} onClick={apply}>应用到布局</Button>
            </DialogFooter>
        </DialogContent>
    )
}
