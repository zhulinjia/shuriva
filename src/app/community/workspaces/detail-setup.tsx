import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { getDatasourceSchema } from "@/services/api/datasources"
import { schemaQueryKey } from "../queries"
import { detailEntries, detailIdentity, detailSections, type Entry } from "./detail-settings"
import type { ComponentChange } from "./component-management"

type Props = {
    item: Extract<WorkspaceDocument["components"][number], { type: "detail" | "table" }>
    query: WorkspaceQuery
    done: (change?: ComponentChange) => void
}

function FieldList({ entries, update }: { entries: Entry[]; update: (entries: Entry[]) => void }) {
    return <div className="grid gap-3">
        {entries.map((entry, index) => {
            function patch(value: Partial<Entry>) {
                update(entries.map((field, i) => i === index ? { ...field, ...value } : field))
            }
            return <div key={entry.field} className="grid min-w-0 grid-cols-2 items-center gap-2 sm:grid-cols-3">
                <span className="col-span-2 text-sm wrap-anywhere sm:col-span-1">{entry.field}</span>
                <Input aria-label={entry.field + "显示名"} placeholder={entry.field} value={entry.label ?? ""} maxLength={120}
                    onChange={e => patch({ label: e.target.value })} />
                <Input aria-label={entry.field + "分组"} placeholder="基本信息" maxLength={120} value={entry.group}
                    onChange={e => patch({ group: e.target.value })} />
            </div>
        })}
    </div>
}

export function DetailSetup({ item, query, done }: Props) {
    const add = item.type === "table"
    const source = query.datasourceId
    const schema = useQuery({ queryKey: schemaQueryKey(source), queryFn: ({ signal }) => getDatasourceSchema(source, signal),
        enabled: add, refetchOnMount: "always", retry: false })
    const keyField = add && schema.isSuccess && !schema.isFetching ? detailIdentity(schema.data, query) : undefined
    const [entries, update] = useState(() => detailEntries(item, query))
    const sections = detailSections(entries)
    const [preview, setPreview] = useState(false)
    return <Dialog open onOpenChange={open => { if (!open) done() }}>
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
            <DialogHeader>
                <DialogTitle>{add ? "添加行详情" : "设置详情分组"}</DialogTitle>
                <DialogDescription>同名分组合并展示。留空使用原字段名或基本信息分组。预览只展示布局。</DialogDescription>
            </DialogHeader>
            <div className="min-h-0 overflow-auto p-1">
                {add && !keyField ? schema.isFetching ? <p role="status">正在核对主键…</p> :
                    <p role="alert">无法添加。请检查连接，并确认表格包含可读、可筛选的文本或整数单列主键。</p> :
                    preview && sections.success ? sections.data.map(section => <div key={section.title} className="mb-4 wrap-anywhere">
                        <h3 className="mb-2 border-b pb-2 text-sm font-medium">{section.title}</h3>
                        <div className="grid grid-cols-2 gap-3 text-sm text-muted-foreground">{section.fields.map(f =>
                            <span key={f.field}>{f.label ?? f.field}</span>)}</div>
                    </div>) : <>
                        <div className="mb-2 hidden grid-cols-3 gap-2 text-xs text-muted-foreground sm:grid">
                            <span>字段</span><span>显示名</span><span>分组</span>
                        </div>
                        <FieldList entries={entries} update={update} />
                    </>}
                {!sections.success && <p role="alert">最多 20 个分组，每组最多 100 个字段，请调整分组。</p>}
            </div>
            <DialogFooter>
                <Button variant="outline" onClick={() => done()}>取消</Button>
                <Button variant="outline" disabled={!sections.success || (add && !keyField)} onClick={() => setPreview(!preview)}>
                    {preview ? "返回编辑" : "预览布局"}
                </Button>
                <Button disabled={!sections.success || (add && !keyField)} onClick={() => {
                    if (sections.success) done({ action: "sections", sections: sections.data, keyField })
                }}>应用到布局</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
}
