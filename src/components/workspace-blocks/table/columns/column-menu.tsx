import { useContext } from "react"
import { ArrowDown, ArrowUp, CodeXml, EllipsisVertical, EyeOff, ListFilter, Pin, PinOff, Settings2, Sparkles, WrapText } from "lucide-react"
import {
    DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel,
    DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import { EditTargetContext, PanelContext } from "../../container/panel-context"
import type { BlockResult } from "../../shared/types"
import type { SearchProps } from "../filters/rules"
import type { TableLayout } from "./use-table-layout"

export function FormatColumnItem({ scripts, field }: { scripts?: BlockResult["columnScripts"]; field: string }) {
    const target = useContext(EditTargetContext)
    const panels = useContext(PanelContext)
    if (!target || !scripts?.enabled || !scripts.fields.includes(field)) return null
    return <DropdownMenuItem disabled={target.disabled} onClick={() => {
        panels?.open()
        target.select(scripts.componentId, field)
    }}><Sparkles />AI 格式化</DropdownMenuItem>
}

export function ColumnMenu({ column, layout, scripts, search, onSort }: {
    column: WorkspaceTableColumn
    layout: TableLayout
    scripts?: BlockResult["columnScripts"]
    search: SearchProps
    onSort?: (order: NonNullable<WorkspaceQuery["orderBy"]>) => void
}) {
    const { field, label = field, pin, wrap } = column
    const pinned = pin === "left" || pin === "right"
    return <DropdownMenu>
        <DropdownMenuTrigger type="button" aria-label={"列菜单 " + label} title="列菜单"
            className="absolute top-1/2 right-2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-fine:opacity-0 group-hover/header:opacity-100 group-focus-within/header:opacity-100 data-popup-open:opacity-100">
            <EllipsisVertical className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuGroup>
                <DropdownMenuLabel className="truncate" title={field}>{field}</DropdownMenuLabel>
                {onSort && <>
                    <DropdownMenuItem onClick={() => onSort({ field, direction: "asc" })}><ArrowUp />升序</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => onSort({ field, direction: "desc" })}><ArrowDown />降序</DropdownMenuItem>
                </>}
                {search.fields.includes(field) && <DropdownMenuItem onClick={() => search.openFilter?.current?.(field)}>
                    <ListFilter />筛选此列
                </DropdownMenuItem>}
                <FormatColumnItem scripts={scripts} field={field} />
                {scripts?.fields.includes(field) && <DropdownMenuItem onClick={() => scripts.open(field)}>
                    <CodeXml />显示脚本
                </DropdownMenuItem>}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => layout.change(field, { pin: pinned ? "none" : "left" })}>
                {pinned ? <><PinOff />取消固定</> : <><Pin />固定到左侧</>}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => layout.change(field, { wrap: wrap === false })}>
                <WrapText />{wrap === false ? "自动换行" : "取消自动换行"}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={layout.visible.length === 1} onClick={() => layout.change(field, { hidden: true })}>
                <EyeOff />隐藏此列
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => layout.showSettings(field)}><Settings2 />列设置</DropdownMenuItem>
        </DropdownMenuContent>
    </DropdownMenu>
}
