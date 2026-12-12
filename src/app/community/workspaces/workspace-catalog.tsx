import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { datasourceListQuery, workspaceListQuery } from "../queries"
import { memo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Copy, Info, LayoutGrid, Pencil, Plus, Search, Trash2 } from "lucide-react"
import { PageContainer } from "@/components/layout/page-container"
import { EngineMark } from "@/components/datasources/engine-mark"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { formatDateTime } from "@/lib/format"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { engineName } from "../datasources/source-display"

const PAGE_SIZE = 40

export function WorkspaceCatalog({ onCreate, onOpen }: { onCreate: () => void; onOpen: (id: string) => void }) {
    const workspaces = useQuery(workspaceListQuery)
    const sources = useQuery(datasourceListQuery)
    const [search, setSearch] = useState("")
    const [sourceFilter, setSourceFilter] = useState("all")
    const [pageIndex, setPageIndex] = useState(0)
    const searchTerm = search.trim().toLowerCase()
    const rows = (workspaces.data ?? []).filter((item) =>
        item.title.toLowerCase().includes(searchTerm) && (sourceFilter === "all" || item.datasourceIds.includes(sourceFilter)),
    )
    const pages = Math.ceil(rows.length / PAGE_SIZE)
    const page = Math.min(pageIndex, Math.max(0, pages - 1))
    const createButton = <Button type="button" onClick={onCreate}><Plus aria-hidden="true" />创建工作台</Button>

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
                <p className="mt-2 text-label font-medium">{workspaces.data.length ? "没有找到工作台" : "还没有工作台"}</p>
                <p className="mt-1 text-caption text-muted-foreground">{workspaces.data.length ? "换个名称或数据源试试。" : "从创建入口描述需求，创建第一个工作台。"}</p>
                {!workspaces.data.length && createButton}
            </div>
        )
        return (
            <ul className="divide-y divide-border">
                {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((workspace) => (
                    <WorkspaceCatalogRow key={workspace.id} workspace={workspace}
                        sources={sources.data} loadingSources={sources.isPending} onOpen={onOpen} />
                ))}
            </ul>
        )
    }

    return (
        <PageContainer eyebrow="WORKSPACES" title="我的工作台" description="把重复的业务查询，变成随时可以打开的工具。" actions={createButton}>
            <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1 sm:max-w-sm">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <Input value={search} onChange={(event) => { setSearch(event.target.value); setPageIndex(0) }}
                        placeholder="搜索工作台" aria-label="搜索工作台" className="pl-8" />
                </div>
                <Select items={[{ value: "all", label: "全部数据源" }, ...(sources.data ?? []).map((source) => ({ value: source.id, label: source.name }))]}
                    value={sourceFilter} onValueChange={(value) => { setSourceFilter(String(value)); setPageIndex(0) }}>
                    <SelectTrigger aria-label="按数据源筛选"><SelectValue /></SelectTrigger>
                    <SelectContent align="start">
                        <SelectItem value="all">全部数据源</SelectItem>
                        {sources.data?.map((source) => <SelectItem key={source.id} value={source.id}>{source.name}</SelectItem>)}
                    </SelectContent>
                </Select>
                <span className="ml-auto text-caption text-muted-foreground tabular-nums">{rows.length} 个工作台</span>
            </div>
            <div className="mt-3 overflow-hidden rounded-lg border border-border bg-card">
                <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,320px)_120px_104px] gap-4 border-b border-border bg-muted/50 px-4 py-2 text-caption font-medium min-[981px]:grid">
                    <span>工作台</span><span>使用的数据源</span><span>修改时间</span><span className="sr-only">操作</span>
                </div>
                {content()}
                {pages > 1 && <div className="flex items-center justify-end gap-3 border-t p-2">
                    <Button variant="outline" size="sm" disabled={!page} onClick={() => setPageIndex(page - 1)}>上一页</Button>
                    <span>{page + 1} / {pages}</span>
                    <Button variant="outline" size="sm" disabled={page + 1 >= pages} onClick={() => setPageIndex(page + 1)}>下一页</Button>
                </div>}
            </div>
            <p className="mt-3 flex items-start gap-1.5 text-caption text-muted-foreground">
                <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />工作台的重命名、复制和删除入口暂未接入，保留用于后续开发。
            </p>
        </PageContainer>
    )
}

const WorkspaceCatalogRow = memo(function WorkspaceCatalogRow({
    workspace,
    sources,
    loadingSources,
    onOpen,
}: {
    workspace: WorkspaceSummary
    sources?: PublicDatasource[]
    loadingSources: boolean
    onOpen: (id: string) => void
}) {
    const ids = new Set(workspace.datasourceIds)
    const bound = sources?.filter((source) => ids.has(source.id)) ?? []
    const { title, description } = workspace
    return (
        <li className="grid items-center gap-3 px-3 py-3 transition-colors hover:bg-accent min-[981px]:grid-cols-[minmax(0,1fr)_minmax(0,320px)_120px_104px] min-[981px]:gap-4 min-[981px]:px-4">
            <div className="flex min-w-0 items-center gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                    <LayoutGrid className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                    <button
                        type="button"
                        className="block truncate text-left text-label font-medium underline-offset-2 hover:underline"
                        disabled={workspace.unavailable}
                        onClick={() => onOpen(workspace.id)}
                    >
                        {title}
                    </button>
                    <p className="mt-0.5 line-clamp-1 text-caption text-muted-foreground">{workspace.unavailable ? "此工作台的保存格式暂时无法读取。" : description}</p>
                </div>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {bound.map((source) => (
                    <span key={source.id} className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-caption text-muted-foreground">
                        <EngineMark engine={engineName[source.engine]} size="sm" />
                        <span className="truncate">{source.name}</span>
                    </span>
                ))}
                {bound.length === 0 && <span className="text-caption text-muted-foreground">{loadingSources ? "正在读取数据源…" : "数据源不可用或已移除"}</span>}
            </div>
            <span className="text-caption text-muted-foreground tabular-nums">
                <span className="min-[981px]:hidden">修改于 </span>{formatDateTime(workspace.updatedAt)}
            </span>
            <div className="flex items-center gap-0.5 min-[981px]:justify-end">
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`重命名 ${title}（待接入）`} title="待接入" disabled>
                    <Pencil aria-hidden="true" />
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`复制 ${title}（待接入）`} title="待接入" disabled>
                    <Copy aria-hidden="true" />
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`删除 ${title}（待接入）`} title="待接入" disabled>
                    <Trash2 aria-hidden="true" />
                </Button>
            </div>
        </li>
    )
})
