import { useState } from "react"
import { Check, ChevronDown, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { WORKSPACE_QUERY_FILTER_LIMIT, type TableQueryParams } from "@shared/schemas/table-query"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace"
import { DEFAULT_TABLE_VIEW, tableViewsSchema, validateViewReferences, type TableView } from "@shared/schemas/workspace-blocks/table-views"
import { captureView } from "./view-columns"

type ViewProps = {
    fields: readonly string[]
    columns: readonly WorkspaceTableColumn[]
    value?: TableQueryParams
    views?: readonly TableView[]
    fixedCount?: number
    active?: string
    onSelect: (view?: TableView) => void
    onCommit?: (views: TableView[]) => void
}

type Pending = { type: "update" | "delete"; view: TableView }

function ViewChoice({ name, current, select }: { name: string; current: boolean; select: () => void }) {
    return (
        <Button
            type="button" size="sm" variant={current ? "secondary" : "ghost"}
            className="min-w-0 flex-1 justify-start" title={name}
            aria-label={"切换到 " + name} aria-pressed={current} onClick={select}
        >
            <span className="truncate">{name}</span>
            {current && <Check aria-hidden className="ml-auto" />}
        </Button>
    )
}

function useViewMenu({ fields, columns, value, views = [], fixedCount, onSelect, onCommit }: ViewProps) {
    const [open, setOpen] = useState(false)
    const [name, setName] = useState("")
    const [pending, setPending] = useState<Pending>()
    const [error, setError] = useState("")

    function select(view?: TableView) {
        setOpen(false)
        onSelect(view)
    }

    function commit(action?: Pending) {
        if (!onCommit) return
        if (action && !views.includes(action.view)) {
            setError("视图已发生变化，请重新选择。")
            setPending(undefined)
            return
        }
        const target = action?.view.name ?? name
        const snapshot = captureView(target, fields, columns, value)
        const next = action?.type === "delete" ? views.filter((view) => view !== action.view)
            : action?.type === "update" ? views.map((view) => view === action.view ? snapshot : view)
                : [...views, snapshot]
        const parsed = tableViewsSchema.safeParse(next)
        if (!parsed.success) {
            setError(parsed.error.issues[0]?.message ?? "请检查视图名称及列设置。")
            return
        }
        if (!validateViewReferences(parsed.data, fields, fixedCount)) {
            setError(`只能保存查询输出列上的条件，请核对搜索、筛选与排序，合计条件不能超过 ${WORKSPACE_QUERY_FILTER_LIMIT} 项。`)
            return
        }
        setOpen(false)
        onCommit(parsed.data)
    }

    function confirm(action?: Pending) {
        setPending(action)
        setError("")
    }

    function toggle(next: boolean) {
        setOpen(next)
        if (next) { setName(""); confirm() }
    }

    function rename(value: string) {
        setName(value)
        setError("")
    }

    return { open, toggle, name, rename, pending, confirm, error, select, commit }
}

export function TableViews(props: ViewProps) {
    const { views = [], active, onCommit } = props
    const { open, toggle, name, rename, pending, confirm, error, select, commit } = useViewMenu(props)
    const selected = views.find((item) => item.name === active)
    if (!onCommit && !views.length) return null
    const label = selected?.name ?? (views.length ? "切换视图" : "保存视图")

    return (
        <Popover open={open} onOpenChange={toggle}>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" aria-label={label + "（表格视图）"}
                title={views.length ? "切换已保存的表格视图" : "保存列布局、搜索、高级筛选、排序和每页条数"} />}>
                <span className="max-w-28 truncate">{label}</span><ChevronDown aria-hidden />
            </PopoverTrigger>
            <PopoverContent align="start" className="max-h-[min(76dvh,var(--available-height))] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto">
                <PopoverTitle>{views.length ? "切换视图" : "保存当前视图"}</PopoverTitle>
                {onCommit && (
                    <PopoverDescription className="text-xs">
                        把列布局、搜索内容、高级筛选值、排序和每页条数保存到工作台，下次可一键切换。普通筛选控件不受影响。
                    </PopoverDescription>
                )}
                {views.length > 0 && <div className="grid gap-1">
                    <div className="flex">
                        <ViewChoice name={DEFAULT_TABLE_VIEW} current={!selected} select={() => select()} />
                    </div>
                    {views.map((view) => (
                        <div key={view.name} className="flex min-w-0 items-center gap-1">
                            <ViewChoice name={view.name} current={selected === view} select={() => select(view)} />
                            {onCommit && (
                                <>
                                    <Button
                                        type="button" size="icon-sm" variant="ghost" aria-label={"更新视图 " + view.name}
                                        title="用当前设置更新视图" onClick={() => confirm({ type: "update", view })}
                                    ><RefreshCw /></Button>
                                    <Button
                                        type="button" size="icon-sm" variant="ghost" aria-label={"删除视图 " + view.name}
                                        title="删除视图" onClick={() => confirm({ type: "delete", view })}
                                    ><Trash2 /></Button>
                                </>
                            )}
                        </div>
                    ))}
                </div>}
                {onCommit && (pending ? (
                    <div className="grid gap-2 border-t pt-2">
                        <p className="text-xs wrap-anywhere">
                            {pending.type === "update" ? "用当前设置覆盖" : "删除视图"}「{pending.view.name}」？
                        </p>
                        <div className="flex justify-end gap-2">
                            <Button type="button" size="sm" variant="ghost" onClick={() => confirm()}>取消</Button>
                            <Button type="button" size="sm" variant={pending.type === "delete" ? "destructive" : "default"} onClick={() => commit(pending)}>
                                {pending.type === "delete" ? "确认删除" : "确认更新"}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <form onSubmit={(e) => { e.preventDefault(); commit() }} className="flex items-center gap-2 border-t pt-2">
                        <Input
                            aria-label="视图名称" placeholder="输入视图名称" className="h-7 min-w-0" value={name}
                            onChange={(event) => rename(event.target.value)}
                        />
                        <Button type="submit" size="sm">保存视图</Button>
                    </form>
                ))}
                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            </PopoverContent>
        </Popover>
    )
}
