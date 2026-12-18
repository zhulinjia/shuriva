import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { datasourceListQuery, workspaceListQuery, workspaceTrashQuery } from "../queries"
import { memo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { LayoutGrid, Plus, Search, Star, Trash2 } from "lucide-react"
import { PageContainer } from "@/components/layout/page-container"
import { MobileNavigation } from "../layout/community-sidebar"
import { EngineMark } from "@/components/datasources/engine-mark"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { formatDateTime } from "@/lib/format"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { engineName } from "../datasources/source-display"
import { ManagementDialog, WorkspaceMenu } from "./workspace-management"
import { useWorkspaceManagement, type ChooseAction } from "./use-workspace-management"

const PAGE_SIZE = 40
const views = { all: "全部", favorites: "已收藏", trash: "回收站" }
type View = keyof typeof views
const columns = "@min-[640px]:grid-cols-[minmax(0,1fr)_30%_110px_2rem] gap-x-3 px-3 @min-[640px]:px-4"

function useCatalogFilters() {
    const [view, setView] = useState<View>("all")
    const active = useQuery(workspaceListQuery)
    const trash = useQuery({ ...workspaceTrashQuery, enabled: view === "trash" })
    const workspaces = view === "trash" ? trash : active
    const [search, setSearch] = useState("")
    const [sourceFilter, setSourceFilter] = useState("all")
    const [group, setGroup] = useState("")
    const [pageIndex, setPageIndex] = useState(0)
    const searchTerm = search.trim().toLowerCase()
    const groups = [...new Set(workspaces.data?.flatMap(row => row.group ? [row.group] : []))].sort((a, b) => a.localeCompare(b, "zh-CN"))
    const rows = (workspaces.data ?? []).filter((item) =>
        (view !== "favorites" || item.favorite) &&
        (!group || group === (item.group ? "group:" + item.group : "none")) &&
        item.title.toLowerCase().includes(searchTerm) && (sourceFilter === "all" || item.datasourceIds.includes(sourceFilter)),
    )
    const pages = Math.ceil(rows.length / PAGE_SIZE)
    const page = Math.min(pageIndex, Math.max(0, pages - 1))
    function switchView(next: View) {
        setView(next)
        setGroup("")
        setSourceFilter("all")
        setSearch("")
        setPageIndex(0)
    }
    return { view, switchView, workspaces, rows, page, pages, setPageIndex, group, groups, setGroup, sourceFilter, setSourceFilter, search, setSearch }
}

function CatalogFilters({ filters, sources }: { filters: ReturnType<typeof useCatalogFilters>; sources?: PublicDatasource[] }) {
    const { search, setSearch, sourceFilter, setSourceFilter, group, groups, setGroup, setPageIndex } = filters
    return <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 basis-full @min-[580px]:max-w-sm @min-[580px]:flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input value={search} onChange={event => { setSearch(event.target.value); setPageIndex(0) }}
                placeholder="搜索工作台" aria-label="搜索工作台" className="pl-8" />
        </div>
        {(!!groups.length || group) && <NativeSelect aria-label="按分组筛选" className="max-w-[48%] @min-[580px]:max-w-44"
            value={group} onChange={e => { setGroup(e.target.value); setPageIndex(0) }}>
            <option value="">全部分组</option>
            <option value="none">未分组</option>
            {group.startsWith("group:") && !groups.includes(group.slice(6)) && <option value={group}>{group.slice(6)}</option>}
            {groups.map(name => <option key={name} value={"group:" + name}>{name}</option>)}
        </NativeSelect>}
        <NativeSelect aria-label="按数据源筛选" className="max-w-[48%] @min-[580px]:max-w-44" value={sourceFilter}
            onChange={e => { setSourceFilter(e.target.value); setPageIndex(0) }}>
            <option value="all">全部数据源</option>
            {sources?.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
        </NativeSelect>
        <span className="ml-auto text-caption text-muted-foreground tabular-nums">{filters.rows.length} 个工作台</span>
    </div>
}

export function WorkspaceCatalog({ onCreate, onOpen, onPendingChange }: {
    onCreate: () => void; onOpen: (id: string) => void; onPendingChange: (pending: boolean) => void
}) {
    const sources = useQuery(datasourceListQuery)
    const filters = useCatalogFilters()
    const { workspaces, rows, page, pages, setPageIndex, view, switchView, groups } = filters
    const management = useWorkspaceManagement(onPendingChange, () => switchView("all"))
    const createButton = <Button type="button" onClick={onCreate}><Plus aria-hidden="true" />创建工作台</Button>

    const empty = view === "all" && workspaces.isSuccess && !workspaces.data.length
    function content() {
        if (workspaces.isPending) return <p role="status" className="px-4 py-10 text-center text-label">正在读取工作台…</p>
        if (workspaces.isError) return (
            <div className="px-4 py-10 text-center">
                <p role="alert" className="text-label text-destructive">工作台加载失败。</p>
                <Button variant="outline" size="sm" onClick={() => void workspaces.refetch()}>重试</Button>
            </div>
        )
        if (!workspaces.data.length || !rows.length) return (
            <div className="px-4 py-12 text-center">
                <LayoutGrid className="mx-auto size-7 text-muted-foreground" aria-hidden="true" />
                <p className="mt-2 text-label font-medium">{empty ? "还没有工作台" : view === "trash" && !workspaces.data.length
                    ? "回收站为空" : view === "favorites" && !workspaces.data.some(item => item.favorite) ? "还没有收藏的工作台" : "没有找到工作台"}</p>
                {empty && <p className="mt-1 text-caption text-muted-foreground">从一个业务问题开始，随时将查询结果保存为工作台。</p>}
                {empty && <div className="mt-5">{createButton}</div>}
            </div>
        )
        return (
            <ul aria-label="工作台列表" className="divide-y divide-border">
                {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((workspace) => (
                    <WorkspaceCatalogRow key={workspace.id} workspace={workspace}
                        choose={management.choose} pending={management.pending}
                        sources={sources.data} loadingSources={sources.isPending} onOpen={onOpen} />
                ))}
            </ul>
        )
    }

    return (
        <PageContainer leading={<MobileNavigation />} title="我的工作台" className="@container" actions={empty ? null : createButton}>
            <div className="mb-3 flex flex-wrap items-center gap-2">
                <div role="group" aria-label="工作台范围" className="inline-flex gap-0.5 rounded-lg bg-muted p-0.5">
                    {(Object.keys(views) as View[]).map(key => <Button key={key} size="sm" variant="ghost"
                        aria-pressed={view === key} className="aria-pressed:bg-card aria-pressed:shadow-xs"
                        disabled={management.pending} onClick={() => switchView(key)}>
                        {views[key]}
                    </Button>)}
                </div>
                {management.result && <span role="status" className="text-xs text-success">{management.result}</span>}
                {!management.prompt && management.error && <span role="alert" className="text-xs text-destructive">{management.error}</span>}
            </div>
            {management.prompt && <ManagementDialog prompt={management.prompt} groups={groups} state={management} />}
            {empty ? content() : <>
            <CatalogFilters filters={filters} sources={sources.data} />
            <div className="mt-3 overflow-hidden rounded-lg border border-border bg-card">
                <div className={columns + " hidden border-b border-border bg-muted/50 py-2 text-caption font-medium @min-[640px]:grid"}>
                    <span>工作台</span><span>使用的数据源</span><span>{view === "trash" ? "移入时间" : "修改时间"}</span><span className="sr-only">操作</span>
                </div>
                {content()}
                {pages > 1 && <div className="flex items-center justify-end gap-3 border-t p-2">
                    <Button variant="outline" size="sm" disabled={!page} onClick={() => setPageIndex(page - 1)}>上一页</Button>
                    <span>{page + 1} / {pages}</span>
                    <Button variant="outline" size="sm" disabled={page + 1 >= pages} onClick={() => setPageIndex(page + 1)}>下一页</Button>
                </div>}
            </div>
            </>}
        </PageContainer>
    )
}

const WorkspaceCatalogRow = memo(function WorkspaceCatalogRow({
    workspace,
    sources,
    loadingSources,
    onOpen,
    choose,
    pending,
}: {
    workspace: WorkspaceSummary
    sources?: PublicDatasource[]
    loadingSources: boolean
    onOpen: (id: string) => void
    choose: ChooseAction
    pending: boolean
}) {
    const ids = new Set(workspace.datasourceIds)
    const bound = sources?.filter((source) => ids.has(source.id)) ?? []
    const { title, description } = workspace
    return (
        <li className={columns + " grid grid-cols-[minmax(0,1fr)_2rem] items-center gap-y-1.5 py-3 transition-colors hover:bg-accent"}>
            <div className="flex min-w-0 items-center gap-3">
                {workspace.trashedAt ? <Trash2 className="mx-2 size-4 shrink-0 text-muted-foreground" aria-hidden /> :
                    <Button variant="ghost" size="icon" disabled={pending}
                        aria-label={(workspace.favorite ? "取消收藏 " : "收藏 ") + title}
                        title={workspace.favorite ? "取消收藏" : "收藏"} onClick={() => choose(workspace, "favorite")}>
                        <Star className={workspace.favorite ? "fill-current text-warning" : "text-muted-foreground"} aria-hidden />
                    </Button>}
                <div className="min-w-0 flex-1">
                    {workspace.trashedAt ? <span className="block truncate text-label font-medium" title={title}>{title}</span> :
                    <button
                        type="button"
                        className="block max-w-full truncate text-left text-label font-medium underline-offset-2 hover:underline"
                        disabled={workspace.unavailable || pending} title={title}
                        onClick={() => onOpen(workspace.id)}
                    >
                        {title}
                    </button>}
                    <div className="mt-0.5 flex items-center gap-1.5 text-caption text-muted-foreground">
                        {workspace.group && <span className="max-w-[65%] shrink-0 truncate rounded bg-primary/10 px-1.5 text-primary"
                            title={workspace.group}>{workspace.group}</span>}
                        <span className="truncate">{workspace.unavailable ? "此工作台的保存格式暂时无法读取。" : description}</span>
                    </div>
                </div>
            </div>
            <div className="col-start-1 flex min-w-0 flex-wrap items-center gap-1.5 pl-11 @min-[640px]:col-auto @min-[640px]:pl-0">
                {bound.map((source) => (
                    <span key={source.id} className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-caption text-muted-foreground">
                        <EngineMark engine={engineName[source.engine]} size="sm" />
                        <span className="truncate">{source.name}</span>
                    </span>
                ))}
                {bound.length === 0 && <span className="text-caption text-muted-foreground">{loadingSources ? "正在读取数据源…" : "数据源不可用或已移除"}</span>}
            </div>
            <span className="col-start-1 pl-11 text-caption text-muted-foreground tabular-nums @min-[640px]:col-auto @min-[640px]:pl-0">
                <span className="@min-[640px]:hidden">{workspace.trashedAt ? "移入于 " : "修改于 "}</span>{formatDateTime(workspace.trashedAt ?? workspace.updatedAt)}
            </span>
            <div className="col-start-2 row-start-1 @min-[640px]:col-start-4">
                <WorkspaceMenu workspace={workspace} choose={choose} disabled={pending} />
            </div>
        </li>
    )
})
