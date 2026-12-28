import { lazy, Suspense, useState } from "react"
import { Copy, Ellipsis, Eye, EyeOff, LayoutList, ListPlus, MousePointerClick, Pencil, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react"
import { hasRowIdentity, type WorkspaceDocument, type WorkspaceQuery } from "@shared/schemas/workspace"
import { DetailSetup } from "./detail-setup"
import { canEditRecordLayout } from "./record-layout-editor"
import { layoutSources } from "@shared/record-layout"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
    DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { ComponentChange } from "./component-management"

const RecordSetup = lazy(() => import("./insert-setup"))
const RecordLayoutSetup = lazy(() => import("./record-layout-setup"))
const BorrowLayoutSetup = lazy(() => import("./borrow-layout-setup"))

type Component = WorkspaceDocument["components"][number]
type Controls = {
    disabled: boolean
    changed: boolean
    renaming?: { id: string; name: string }
    rename: (draft?: { id: string; name: string }) => void
    onSelect?: (id: string) => void
    onChange: (id: string, change: ComponentChange) => boolean
}

export function ComponentMenu({ item, document, controls, query, nested, hasDetail }: {
    document: WorkspaceDocument
    item: Component; controls: Controls; query?: WorkspaceQuery; nested: boolean; hasDetail: boolean
}) {
    const [detail, setDetail] = useState(false)
    const [setup, setSetup] = useState<"form" | "button" | "records" | "display" | "borrow">()
    const { onSelect, disabled, changed, onChange } = controls
    const { id, title, layout } = item
    const { renaming, rename } = controls
    function finish(change?: ComponentChange) {
        setSetup(undefined)
        if (change) onChange(id, change)
    }
    if (renaming?.id === id) return <form className="flex min-w-0 basis-full items-center gap-1 pl-6" onSubmit={event => {
        event.preventDefault()
        if (!disabled && onChange(id, { action: "rename", title: renaming.name })) rename()
    }}>
        <Input aria-label="组件名称" autoFocus required maxLength={120} value={renaming.name} onChange={e => rename({ id, name: e.target.value })}
            onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); rename() } }} />
        <Button type="submit" size="sm" disabled={disabled || !renaming.name.trim()}>确定</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => rename()}>取消改名</Button>
    </form>
    const source = item.type === "table" && !item.rowsFrom && !item.form?.standalone && query && hasRowIdentity(query) ? item : undefined
    const canAddDetail = source && !hasDetail && source.subview?.event !== "inspect"
    const records = canEditRecordLayout(item, query) ? item : undefined
    return <>
    <DropdownMenu>
        <DropdownMenuTrigger aria-label={"管理组件 " + title} disabled={disabled || !!renaming}
            render={<Button variant="ghost" size="icon-sm" title="管理组件" />}>
            <Ellipsis aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
            {item.type !== "placeholder" && <DropdownMenuItem disabled={!onSelect} onClick={() => onSelect?.(id)}>
                <Sparkles />{changed ? "应用并交给 AI" : "交给 AI 修改"}
            </DropdownMenuItem>}
            <DropdownMenuItem onClick={() => rename({ id, name: title })}><Pencil />重命名</DropdownMenuItem>
            <DropdownMenuItem onClick={() => onChange(id, { action: "visibility", hidden: !layout?.hidden })}>
                {layout?.hidden ? <><Eye />显示组件</> : <><EyeOff />隐藏组件</>}
            </DropdownMenuItem>
            {!(item.type === "detail" && item.rowFrom) &&
                <DropdownMenuItem onClick={() => onChange(id, { action: "duplicate" })}><Copy />复制组件</DropdownMenuItem>}
            {item.type === "detail" && query && <DropdownMenuItem onClick={() => setDetail(true)}>设置详情分组</DropdownMenuItem>}
            {(records || canAddDetail || (source && !nested)) && <DropdownMenuSeparator />}
            {records && <DropdownMenuItem onClick={() => setSetup("display")}><LayoutList />调整记录展示</DropdownMenuItem>}
            {records && layoutSources(document, id).length > 0 &&
                <DropdownMenuItem onClick={() => setSetup("borrow")}><Copy />借用记录展示</DropdownMenuItem>}
            {canAddDetail && <DropdownMenuItem onClick={() => setDetail(true)}>添加行详情</DropdownMenuItem>}
            {source && !nested && <>
                <DropdownMenuItem onClick={() => setSetup("records")}><SlidersHorizontal />设置记录操作</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSetup("form")}><ListPlus />添加独立表单</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSetup("button")}><MousePointerClick />添加新增按钮</DropdownMenuItem>
            </>}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => onChange(id, { action: "remove" })}><Trash2 />删除组件</DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
    {detail && query && (item.type === "detail" || item.type === "table") && <DetailSetup item={item} query={query}
        done={change => { setDetail(false); if (change) onChange(id, change) }} />}
    {setup && query && <Dialog open onOpenChange={open => { if (!open) finish() }}>
        <Suspense fallback={<DialogContent><DialogTitle>正在打开设置…</DialogTitle></DialogContent>}>
            {setup === "display" ? records && <RecordLayoutSetup table={records} query={query} done={finish} /> :
                setup === "borrow" ? records && <BorrowLayoutSetup document={document} table={records} query={query} done={finish} /> :
                source && <RecordSetup mode={setup} query={query} table={source} onDone={finish} />}
        </Suspense>
    </Dialog>}
    </>
}
