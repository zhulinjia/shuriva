import { useState } from "react"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { layoutSources } from "@shared/record-layout"
import { viewLabels, type RecordLayout } from "@shared/schemas/workspace-blocks/record-view"
import { Button } from "@/components/ui/button"
import { DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { layoutChoices } from "./record-layout-editor"
import { manageComponent, type ComponentChange } from "./component-management"
import { reviewColumns } from "./table-edit-review"
import { recordLayoutChanges } from "./record-layout-review"

type Props = {
    document: WorkspaceDocument
    table: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    query: WorkspaceQuery
    done: (change?: ComponentChange) => void
}

function preview(document: WorkspaceDocument, table: Props["table"], change: ComponentChange) {
    try {
        const next = manageComponent(document, table.id, change)
        const target = next.components.find(c => c.id === table.id)
        const summary = recordLayoutChanges(document, next)
        if (target?.type === "table") summary.push(...reviewColumns(table.title, table.columns, target.columns))
        return { summary }
    } catch (error) {
        return { issue: error instanceof Error ? error.message : "无法借用此展示，请核对字段和格式。" }
    }
}

function role(view: RecordLayout, field: string) {
    if (field === view.titleField) return "主标题"
    if (field === view.subtitleField) return "副标题"
    if (field === view.statusField) return "状态"
    if (view.emphasis?.includes(field)) return "重点"
    return "分组 " + (1 + (view.sections?.findIndex(s => s.fields.includes(field)) ?? -1))
}

export default function BorrowLayoutSetup({ document, table, query, done }: Props) {
    const sources = layoutSources(document, table.id)
    const [selected, select] = useState(sources[0]?.item.id)
    const [choices, setChoices] = useState(new Map<string, string>())
    const [formats, setFormats] = useState(false)
    const source = sources.find(s => s.item.id === selected)
    if (!source) return null
    const targets = layoutChoices(table, query)
    const fields = source.fields.map(from => ({
        from, to: choices.get(from) ?? (targets.some(c => c.field === from) ? from : ""),
    }))
    const used = new Set(fields.map(pair => pair.to))
    const change = { action: "borrowLayout", input: { sourceId: source.item.id, fields, formats } } as const
    const complete = !used.has("") && used.size === fields.length
    const result = complete ? preview(document, table, change) : undefined
    return <DialogContent className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
        <DialogHeader className="pr-6">
            <DialogTitle>借用记录展示</DialogTitle>
            <DialogDescription className="wrap-anywhere">
                为「{table.title}」匹配展示字段。保留本表的查询、操作与规则。分组使用通用名称，应用后可独立修改。
            </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 grid-cols-1 gap-3 overflow-y-auto p-1">
            <label className="grid gap-1 text-label">参考组件
                <NativeSelect aria-label="参考组件" value={selected} onChange={e => {
                    select(e.target.value)
                    setChoices(new Map())
                }}>
                    {sources.map(({ item, view }) => <option key={item.id} value={item.id}>{item.title} · {viewLabels[view.kind]}</option>)}
                </NativeSelect>
            </label>
            {fields.map(({ from, to }) => <label key={from} className="grid min-w-0 gap-1 sm:grid-cols-2 sm:items-center">
                <span className="text-sm wrap-anywhere">{role(source.view, from)} · {from}</span>
                <NativeSelect className="min-w-0 w-full" aria-label={"对应字段 " + from} value={to}
                    onChange={e => setChoices(new Map(choices).set(from, e.target.value))}>
                    <option value="">选择目标字段</option>
                    {targets.map(c => <option key={c.field} value={c.field} disabled={c.field !== to && used.has(c.field)}>
                        {c.label && c.label !== c.field ? c.label + " · " + c.field : c.field}
                    </option>)}
                </NativeSelect>
            </label>)}
            <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={formats} onChange={e => setFormats(e.target.checked)} />
                为尚未设置格式的字段借用通用格式
            </label>
            {!complete && <p role="status" className="text-xs text-muted-foreground">
                {fields.length > targets.length ? "可见字段不足，请先调整目标查询或列设置。" : "请为每个位置选择不同的可见字段。"}
            </p>}
            {result?.issue && <p role="alert" className="text-sm text-destructive">{result.issue}</p>}
            {result?.summary?.map(line => <p key={line} className="text-sm wrap-anywhere">{line}</p>)}
            {result?.summary?.length === 0 && <p role="status" className="text-sm">展示设置相同，无需修改。</p>}
        </div>
        <DialogFooter>
            <Button variant="outline" onClick={() => done()}>取消</Button>
            <Button disabled={!result?.summary?.length} onClick={() => done(change)}>应用到布局</Button>
        </DialogFooter>
    </DialogContent>
}
