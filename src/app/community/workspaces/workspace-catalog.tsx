import { datasourceListQuery, workspaceListQuery, workspaceTrashQuery } from "../queries"
import { useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { LayoutGrid, Plus, Search, SearchX, Star, Trash2, X } from "lucide-react"
import { PageContainer } from "@/components/layout/page-container"
import { MobileNavigation } from "../layout/community-sidebar"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { cn } from "@/lib/utils"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { ManagementDialog } from "./workspace-management"
import { useWorkspaceManagement } from "./use-workspace-management"
import { WorkspaceCatalogCard } from "./workspace-catalog-card"
import { WorkspaceOnboarding } from "./workspace-onboarding"

const PAGE_SIZE = 40
const views = { all: "全部", favorites: "已收藏", trash: "回收站" }
const viewIcons = { all: LayoutGrid, favorites: Star, trash: Trash2 }
type View = keyof typeof views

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
    const input = useRef<HTMLInputElement>(null)
    const selectStyle = "min-w-0 flex-1 rounded-lg bg-card @min-[580px]:max-w-40 [&>select]:h-10 [&>select]:truncate [&>select]:border-border [&>select]:hover:border-input"
    return <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative min-w-0 basis-full @min-[580px]:max-w-sm @min-[580px]:flex-[2]">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input ref={input} value={search} onChange={event => { setSearch(event.target.value); setPageIndex(0) }}
                placeholder="搜索工作台" aria-label="搜索工作台" className="h-10 border-border bg-card px-9 hover:border-input" />
            {search && <Button variant="ghost" size="icon" aria-label="清空搜索" className="absolute top-1 right-1"
                onClick={() => { setSearch(""); setPageIndex(0); input.current?.focus() }}><X aria-hidden /></Button>}
        </div>
        {(!!groups.length || group) && <NativeSelect aria-label="按分组筛选" className={selectStyle}
            value={group} onChange={e => { setGroup(e.target.value); setPageIndex(0) }}>
            <option value="">全部分组</option>
            <option value="none">未分组</option>
            {group.startsWith("group:") && !groups.includes(group.slice(6)) && <option value={group}>{group.slice(6)}</option>}
            {groups.map(name => <option key={name} value={"group:" + name}>{name}</option>)}
        </NativeSelect>}
        <NativeSelect aria-label="按数据源筛选" className={selectStyle} value={sourceFilter}
            onChange={e => { setSourceFilter(e.target.value); setPageIndex(0) }}>
            <option value="all">全部数据源</option>
            {sources?.map(source => <option key={source.id} value={source.id}>{source.name}</option>)}
        </NativeSelect>
    </div>
}

function CatalogEmpty({ view, filtered, onClear }: { view: View; filtered: boolean; onClear: () => void }) {
    const Icon = filtered ? SearchX : viewIcons[view]
    return <div className="py-16 text-center @lg:py-24">
        <Icon aria-hidden className="mx-auto size-9 text-primary" strokeWidth={1.5} />
        <p role="status" className="mt-5 text-section-title font-semibold text-primary">
            {filtered ? "没有找到工作台" : view === "trash" ? "回收站为空" : "还没有收藏的工作台"}
        </p>
        {filtered ? <Button variant="outline" className="mt-4" onClick={onClear}>清空筛选</Button> :
            <p className="mt-2 text-body text-muted-foreground">{view === "trash"
                ? "移至回收站的工作台可以在这里恢复。" : "点击工作台上的星标，就能在这里快速找到它。"}</p>}
    </div>
}

export function WorkspaceCatalog({ onCreate, onOpen, onPendingChange }: {
    onCreate: () => void; onOpen: (id: string) => void; onPendingChange: (pending: boolean) => void
}) {
    const sources = useQuery(datasourceListQuery)
    const filters = useCatalogFilters()
    const { workspaces, rows, page, pages, setPageIndex, view, switchView, groups } = filters
    const management = useWorkspaceManagement(onPendingChange, () => switchView("all"))
    const createButton = <Button type="button" onClick={onCreate} className="h-9 gap-1 px-2 @sm:h-10 @sm:gap-2 @sm:px-4">
        <Plus aria-hidden />创建工作台
    </Button>

    const empty = view === "all" && workspaces.isSuccess && !workspaces.data.length
    const hasItems = workspaces.isSuccess && (view === "favorites" ? workspaces.data.some(item => item.favorite) : workspaces.data.length > 0)
    const list = useRef<HTMLUListElement>(null)
    function changePage(index: number) {
        setPageIndex(index)
        list.current?.focus({ preventScroll: true })
        list.current?.scrollIntoView({ block: "start" })
    }
    function content() {
        if (workspaces.isPending) return <p role="status" className="py-16 text-center text-muted-foreground">
            {workspaces.fetchStatus === "paused" ? "网络已断开，恢复连接后会自动读取工作台。" : "正在读取工作台…"}
        </p>
        if (workspaces.isError) return (
            <div className="px-4 py-10 text-center">
                <p role="alert" className="mb-3 text-destructive">工作台加载失败。</p>
                <Button variant="outline" onClick={() => void workspaces.refetch()}>重试</Button>
            </div>
        )
        if (!rows.length) return <CatalogEmpty view={view} filtered={hasItems} onClear={() => switchView(view)} />
        return (
            <ul ref={list} tabIndex={-1} aria-label="工作台列表"
                className="grid scroll-mt-6 grid-cols-1 gap-4 outline-none @min-[600px]:grid-cols-2 @min-[900px]:grid-cols-3 @min-[940px]:gap-5 @min-[1240px]:grid-cols-4">
                {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((workspace) => (
                    <WorkspaceCatalogCard key={workspace.id} workspace={workspace}
                        choose={management.choose} pending={management.pending}
                        sources={sources.data} loadingSources={sources.isPending} onOpen={onOpen} />
                ))}
            </ul>
        )
    }

    return (
        <PageContainer leading={<MobileNavigation />} title="我的工作台" actions={empty ? null : createButton}
            className="@container lg:px-10 lg:pt-9 [&>header]:items-center [&>header]:gap-2">
            <div className="mb-5 flex items-center gap-2 border-b @sm:gap-5">
                <div role="group" aria-label="工作台范围" className="-mb-px inline-flex shrink-0 gap-2 @min-[320px]:gap-4 @sm:gap-7">
                    {(Object.keys(views) as View[]).map(key => {
                        const Icon = viewIcons[key]
                        return <Button key={key} variant="ghost" aria-pressed={view === key}
                            className="h-11 gap-2 rounded-none border-0 border-b-2 border-transparent px-1 text-muted-foreground hover:bg-transparent hover:text-primary aria-pressed:border-primary aria-pressed:font-semibold aria-pressed:text-primary"
                            disabled={management.pending} onClick={() => switchView(key)}>
                            <Icon aria-hidden />{views[key]}
                        </Button>
                    })}
                </div>
                {management.result && <span role="status" className="ml-auto min-w-0 text-right text-caption text-balance text-success @min-[340px]:text-label">
                    {management.result}
                </span>}
                {hasItems && <span className={cn("ml-auto text-nav text-muted-foreground tabular-nums", management.result && "@max-[500px]:sr-only")} aria-live="polite">
                    {rows.length} 个<span className="@max-[340px]:sr-only">工作台</span>
                </span>}
            </div>
            {!management.prompt && management.error && <p role="alert" className="mb-4 text-nav text-destructive">{management.error}</p>}
            {management.prompt && <ManagementDialog prompt={management.prompt} groups={groups} state={management} />}
            {empty ? <WorkspaceOnboarding sources={sources} onCreate={onCreate} /> : <>
                {hasItems && <CatalogFilters filters={filters} sources={sources.data} />}
                <div className="mt-5">
                    {content()}
                    {pages > 1 && <div className="mt-6 flex items-center justify-center gap-4">
                        <Button variant="outline" disabled={!page} onClick={() => changePage(page - 1)}>上一页</Button>
                        <span className="text-nav tabular-nums">{page + 1} / {pages}</span>
                        <Button variant="outline" disabled={page + 1 >= pages} onClick={() => changePage(page + 1)}>下一页</Button>
                    </div>}
                </div>
            </>}
        </PageContainer>
    )
}
