import { memo, useEffect, useMemo, useState, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
import { useEventCallback } from "@/components/ui/use-event-callback"
import { ArrowUpRight, Trash2, Database, LayoutDashboard, Plus, RefreshCw, Search, Settings2 } from "lucide-react"
import { Link } from "react-router"
import { labelSources } from "@shared/datasource-labels"
import { isApiEngine, type ListedDatasource, type PublicDatasource } from "@shared/schemas/datasource"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { EngineMark } from "@/components/datasources/engine-mark"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { MobileNavigation } from "../layout/community-sidebar"
import { datasourceListQuery, workspaceListQuery, workspaceTrashQuery } from "../queries"
import { useReportPending } from "../use-report-dirty"
import { useSourceDescriptions } from "./use-source-descriptions"
import { DescriptionAction, DescriptionStatus } from "./source-descriptions"
import { useSourceRemoval } from "./use-source-removal"
import { engineName } from "./source-display"
import { ConnectionSheet, ConnectionStatus } from "./connection-sheet"

type Props = {
    created?: { id: string; message: string }
    dirtyIds: ReadonlySet<string>
    connectionDirty: boolean
    disabled: boolean
    onRemoved: (id: string) => void
    onRemoving: (pending: boolean) => void
    onAdd: () => void
    onSelect: (source: PublicDatasource) => void
}

const columns = "grid grid-cols-[minmax(0,1fr)_4rem_6rem] items-center gap-2 px-3 @min-[620px]:grid-cols-[minmax(0,1fr)_13%_14%_20%_9rem] @min-[620px]:px-5"
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
})

function RelatedWorkspaces({ name, items }: { name: string; items?: WorkspaceSummary[] }) {
    if (!items) return <span className="text-xs text-muted-foreground" title="暂时无法获取关联工作台">—</span>
    if (!items.length) return <span className="text-xs text-muted-foreground">未关联</span>
    return <Popover>
        <PopoverTrigger className="relative inline-flex min-h-8 w-fit items-center gap-1.5 rounded-md text-sm text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={name + " 关联的工作台 " + items.length + " 个"}>
            <LayoutDashboard className="size-3.5" aria-hidden />{items.length} 个
        </PopoverTrigger>
        <PopoverContent className="max-w-[90vw] gap-2 p-2" align="center">
            <PopoverTitle className="truncate px-2 pt-1">{name} · 关联工作台</PopoverTitle>
            <div className="max-h-60 overflow-y-auto overscroll-contain">
                {items.map(item => item.trashedAt ? <span key={item.id} className="block wrap-anywhere px-2 py-2 text-sm text-muted-foreground">
                    {item.title}（回收站）
                </span> : <Link key={item.id} to={"/community?workspace=" + encodeURIComponent(item.id)}
                    className="flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <span className="truncate" title={item.title}>{item.title}</span>
                    <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
                </Link>)}
            </div>
        </PopoverContent>
    </Popover>
}

function groupWorkspaces(active: WorkspaceSummary[] = [], trash: WorkspaceSummary[] = []) {
    const related = new Map<string, WorkspaceSummary[]>()
    const entries = new Map<string, WorkspaceSummary>()
    for (const item of [...active, ...trash]) entries.set(item.id, item)
    for (const item of entries.values()) {
        for (const id of new Set(item.datasourceIds)) {
            const existing = related.get(id)
            if (existing) existing.push(item)
            else related.set(id, [item])
        }
    }
    return related
}

function useRelatedWorkspaces() {
    // Recycled workspaces still reference their sources. Read summaries only, never the workspace documents.
    const active = useQuery({ ...workspaceListQuery, enabled: false })
    const trash = useQuery(workspaceTrashQuery)
    const related = useMemo(() => groupWorkspaces(active.data, trash.data), [active.data, trash.data])
    const isFetching = active.isFetching || trash.isFetching
    return {
        related, isFetching, isSuccess: active.isSuccess && trash.isSuccess, isError: active.isError || trash.isError,
        refetch() { void active.refetch(); void trash.refetch() },
    }
}

function useDirectory({ created, onRemoved, onRemoving }: Props) {
    const sources = useQuery(datasourceListQuery)
    const descriptions = useSourceDescriptions()
    const removal = useSourceRemoval(id => {
        descriptions.stop(id)
        onRemoved(id)
    })
    const [editing, setEditing] = useState<string>()
    const [checking, setChecking] = useState(false)
    useReportPending(removal.pending || checking, onRemoving)
    const summaries = useRelatedWorkspaces()
    const { related } = summaries
    const [search, setSearch] = useState("")
    const [engine, setEngine] = useState("")
    const [order, setOrder] = useState("recent")
    const [notice, setNotice] = useState(created)
    useEffect(() => {
        if (!notice) return
        const timer = setTimeout(() => setNotice(undefined), 5000)
        return () => clearTimeout(timer)
    }, [notice])
    const term = search.trim().toLocaleLowerCase()
    const list = sources.data ?? []
    const labels = new Map(labelSources(list).map(item => [item.id, item.name]))
    const rows = list.filter(item => (!engine || item.engine === engine) &&
        [labels.get(item.id) ?? item.name, engineName[item.engine]].some(value => value.toLocaleLowerCase().includes(term)))
    if (order === "name") rows.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }))
    if (order === "oldest") rows.reverse()
    const empty = sources.isSuccess && !list.length
    const refreshing = sources.isFetching || summaries.isFetching
    function refreshDirectory() {
        void sources.refetch()
        void summaries.refetch()
    }
    function resetFilters() {
        setEngine("")
        setSearch("")
    }
    const remove = useEventCallback((item: ListedDatasource, label: string, draft: boolean) => {
        setNotice(undefined)
        removal.request({ source: item, label, draft, linked: related.get(item.id)?.length ?? 0 })
    })
    return {
        sources, list, labels, rows, related, notice, empty, refreshing, refreshDirectory, summaries, removal, remove,
        filters: { search, setSearch, engine, setEngine, order, setOrder, term, resetFilters },
        progress: descriptions.progress,
        edit: setEditing,
        sheet: editing && <ConnectionSheet key={editing} id={editing}
            pending={checking} onPending={setChecking} close={() => setEditing(undefined)}
            onSaved={message => {
                setEditing(undefined)
                setNotice({ id: editing, message })
            }} />,
    }
}

type Directory = ReturnType<typeof useDirectory>

const noWorkspaces: WorkspaceSummary[] = []
const DirectoryRow = memo(function DirectoryRow({
    item, draft, disabled, onSelect, label, highlighted, filling, workspaces, removing, edit, remove,
}: Pick<Props, "disabled" | "onSelect"> & Pick<Directory, "edit" | "remove"> & {
    item: ListedDatasource
    draft: boolean
    label: string
    highlighted: boolean
    filling?: boolean
    workspaces?: WorkspaceSummary[]
    removing: boolean
}) {
    const api = isApiEngine(item.engine)
    const database = !api && item.engine !== "file"
    const date = new Date(item.createdAt)
    const time = Number.isNaN(date.getTime()) ? "—" : dateFormat.format(date)
    return <li className={columns + " group relative py-3 hover:bg-muted/40 focus-within:bg-muted/40 " +
        (highlighted ? "bg-success-soft" : "")}>
        <button type="button" aria-label={api ? "查看接口" : "查看结构"} aria-describedby={"source-" + item.id}
            disabled={disabled || filling}
            className="flex min-w-0 items-center gap-3 text-left text-sm after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
            onClick={() => onSelect(item)}>
            <EngineMark engine={engineName[item.engine]} size="lg" />
            <span className="min-w-0 flex-1" id={"source-" + item.id}>
                <span className="flex items-center gap-1.5">
                    <span className="truncate font-medium" title={label}>{item.name}</span>
                    {label !== item.name && <span className="max-w-1/2 truncate text-xs text-muted-foreground" title={label}>
                        {label.slice(item.name.length).trim()}
                    </span>}
                    {draft && <span className="shrink-0 text-xs text-warning">未保存</span>}
                </span>
                <span className="block truncate text-xs text-muted-foreground @min-[620px]:hidden">
                    {engineName[item.engine]}<span className="hidden @min-[430px]:inline"> · {time}</span>
                </span>
                {database && <ConnectionStatus id={item.id} />}
            </span>
        </button>
        <span className="hidden text-sm @min-[620px]:inline">{engineName[item.engine]}</span>
        <RelatedWorkspaces name={label} items={workspaces} />
        <span className="hidden text-xs tabular-nums text-muted-foreground @min-[620px]:inline">{time}</span>
        <div className="relative flex items-center justify-end gap-1">
            {!api && <DescriptionAction id={item.id} label={label} draft={draft} disabled={disabled || removing} />}
            {database && <Button variant="ghost" size="icon-sm" aria-label={"连接设置 " + label}
                className="text-muted-foreground" title={draft ? "请先保存该数据源的修改" : "连接设置"}
                disabled={disabled || removing || filling || draft} onClick={() => edit(item.id)}>
                <Settings2 aria-hidden />
            </Button>}
            <Button className="relative text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                variant="ghost" size="icon-sm" title="删除数据源" aria-label={"删除数据源 " + label}
                disabled={disabled || removing || filling} onClick={() => remove(item, label, draft)}>
                <Trash2 aria-hidden />
            </Button>
        </div>
        {!api && <DescriptionStatus id={item.id} />}
    </li>
})

function DirectoryList({ directory, options, refreshButton }: {
    directory: Directory
    options: Props
    refreshButton: ReactNode
}) {
    const { dirtyIds, disabled, onSelect } = options
    const { sources, rows, summaries, labels, progress, notice, related, removal, remove, edit } = directory
    const { search, setSearch, engine, setEngine, order, setOrder, term, resetFilters } = directory.filters
    return <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border bg-card">
        <div className="flex flex-wrap items-center gap-2 p-3">
            <div className="relative w-full @min-[545px]:mr-auto @min-[545px]:w-auto @min-[545px]:max-w-80 @min-[545px]:flex-1">
                <Search aria-hidden className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
                <Input type="search" className="pl-8" aria-label="搜索数据源" placeholder="搜索名称或类型"
                    value={search} onChange={event => setSearch(event.target.value)} />
            </div>
            <NativeSelect aria-label="筛选数据源类型" value={engine} onChange={e => setEngine(e.target.value)}>
                <option value="">全部类型</option>
                {Object.entries(engineName).map(([value, label]) => <option key={value} value={value}>
                    {label}
                </option>)}
            </NativeSelect>
            <NativeSelect aria-label="数据源排序" value={order} onChange={e => setOrder(e.target.value)}>
                <option value="recent">最近添加</option>
                <option value="oldest">最早添加</option>
                <option value="name">名称排序</option>
            </NativeSelect>
            {refreshButton}
        </div>
        {sources.isRefetchError && <p role="alert" className="px-3 pb-2 text-xs text-warning">刷新失败，正在显示上一次的列表。</p>}
        {summaries.isError && <p role="alert" className="px-3 pb-2 text-xs text-warning">无法获取关联工作台，请刷新列表重试。</p>}
        <div className={columns + " border-y bg-muted/70 py-2 text-xs font-medium text-muted-foreground"}>
            <span>数据源名称{(term || engine) && "（" + rows.length + "）"}</span>
            <span className="hidden @min-[620px]:inline">类型</span>
            <span>关联工作台</span>
            <span className="hidden @min-[620px]:inline">添加时间</span>
            <span className="text-center">操作</span>
        </div>
        {rows.length ? <ul aria-label="已连接的数据源" className="min-h-0 divide-y overflow-y-auto overscroll-contain">
            {rows.map(item => <DirectoryRow key={item.id} item={item} draft={dirtyIds.has(item.id)}
                label={labels.get(item.id) ?? item.name} highlighted={notice?.id === item.id} filling={progress.get(item.id)?.busy}
                workspaces={summaries.isSuccess ? related.get(item.id) ?? noWorkspaces : undefined}
                removing={removal.pending} edit={edit} remove={remove} disabled={disabled} onSelect={onSelect} />)}
        </ul> : <p className="px-3 py-10 text-center text-sm text-muted-foreground">
            没有匹配的数据源。<Button variant="link" onClick={resetFilters}>清空搜索</Button>
        </p>}
    </div>
}

export const SourceDirectory = memo(function SourceDirectory(props: Props) {
    const { disabled, connectionDirty, onAdd } = props
    const directory = useDirectory(props)
    const { sources, list, notice, empty, refreshing, refreshDirectory, removal } = directory
    const addButton = <Button onClick={onAdd} disabled={disabled || (!list.length && sources.isFetching)} aria-label="添加数据源">
        <Plus aria-hidden />{connectionDirty ? "继续添加" : "添加数据源"}
    </Button>
    const refreshButton = <Button variant="ghost" size="icon-sm" aria-label="刷新列表" title="刷新列表"
        disabled={refreshing || disabled} onClick={refreshDirectory}>
        <RefreshCw className={refreshing ? "animate-spin" : ""} />
    </Button>
    return <section aria-label="数据源列表" className="@container mx-auto flex h-dvh min-h-[22rem] max-w-6xl flex-col gap-4 p-3 sm:p-5 lg:p-6">
        <header className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
                <MobileNavigation />
                <h1 className="text-xl font-semibold">数据源</h1>
                {sources.data && <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">{list.length}</span>}
            </div>
            {!empty && addButton}
        </header>
        {removal.feedback}
        {directory.sheet}
        {notice && <p role="status" className="text-sm text-success">{notice.message}</p>}
        {sources.isPending ? <p className="text-sm text-muted-foreground">正在读取数据源…</p> :
            sources.isError && !list.length ? <p role="alert" className="text-sm text-destructive">
                读取失败，请重试。<Button variant="outline" size="sm" disabled={sources.isFetching} onClick={refreshDirectory}>重试</Button>
            </p> : !list.length ? <div className="grid justify-items-center gap-3 rounded-lg border border-dashed bg-card px-4 py-14 text-center">
                <Database aria-hidden className="size-7 text-muted-foreground" />
                <h2 className="font-medium">还没有数据源</h2>
                <p className="text-sm text-muted-foreground">连接数据库或 API，或导入 CSV、Excel 文件。</p>
                <div className="flex items-center gap-2">
                    {addButton}
                    {refreshButton}
                </div>
            </div> : <DirectoryList directory={directory} options={props} refreshButton={refreshButton} />}
    </section>
})
