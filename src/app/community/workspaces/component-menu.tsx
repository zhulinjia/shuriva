import { useState } from "react"
import { Copy, Ellipsis, Eye, EyeOff, ListPlus, MousePointerClick, Pencil, Sparkles, Trash2 } from "lucide-react"
import { isPlainRowsQuery, type WorkspaceDocument, type WorkspaceQuery } from "@shared/schemas/workspace"
import { InsertSetup } from "./insert-setup"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
    DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { ComponentChange } from "./component-management"

type Component = WorkspaceDocument["components"][number]
type Controls = {
    disabled: boolean
    changed: boolean
    renaming?: { id: string; name: string }
    rename: (draft?: { id: string; name: string }) => void
    onSelect?: (id: string) => void
    onChange: (id: string, change: ComponentChange) => boolean
}

export function ComponentMenu({ item, controls, query }: { item: Component; controls: Controls; query?: WorkspaceQuery }) {
    const [setup, setSetup] = useState<"form" | "button">()
    const { onSelect, disabled, changed, onChange } = controls
    const { id, title, layout } = item
    const { renaming, rename } = controls
    if (renaming?.id === id) return <form className="flex min-w-0 basis-full items-center gap-1 pl-6" onSubmit={event => {
        event.preventDefault()
        if (!disabled && onChange(id, { action: "rename", title: renaming.name })) rename()
    }}>
        <Input aria-label="组件名称" autoFocus required maxLength={120} value={renaming.name} onChange={e => rename({ id, name: e.target.value })}
            onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); rename() } }} />
        <Button type="submit" size="sm" disabled={disabled || !renaming.name.trim()}>确定</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => rename()}>取消改名</Button>
    </form>
    const source = item.type === "table" && !item.form?.standalone && query && isPlainRowsQuery(query) ? item : undefined
    function add(standalone: "form" | "button") {
        const form = source?.form
        if (form?.operations.includes("insert")) onChange(id, { action: "insert", form: { ...form, standalone } })
        else setSetup(standalone)
    }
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
            {source && <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => add("form")}><ListPlus />添加独立表单</DropdownMenuItem>
                <DropdownMenuItem onClick={() => add("button")}><MousePointerClick />添加新增按钮</DropdownMenuItem>
            </>}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => onChange(id, { action: "remove" })}><Trash2 />删除组件</DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
    {setup && query && source && <InsertSetup standalone={setup} query={query} table={source}
        onDone={form => { setSetup(undefined); if (form) onChange(id, { action: "insert", form }) }} />}
    </>
}
