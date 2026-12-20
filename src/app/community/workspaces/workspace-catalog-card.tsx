import { memo, useState } from "react"
import { Blocks, Folder, ScrollText, Star, Trash2 } from "lucide-react"
import type { PublicDatasource } from "@shared/schemas/datasource"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { EngineMark } from "@/components/datasources/engine-mark"
import { Button } from "@/components/ui/button"
import { formatDateTime } from "@/lib/format"
import { engineName } from "../datasources/source-display"
import type { ChooseAction } from "./use-workspace-management"
import { WorkspaceMenu } from "./workspace-management"

type LogModule = typeof import("../log-center/workspace-logs")

// A compact symbol for the number of blocks, independent of the saved layout or data.
function WorkspaceMark({ count }: { count: number }) {
    return <svg aria-hidden viewBox="0 0 52 40" className="w-9 shrink-0 text-primary @min-[600px]:w-[52px]" fill="currentColor">
        <rect x="6" width="46" height="35" rx="5" opacity=".1" />
        <rect x="1" y="5" width="45" height="34" rx="5" fill="var(--card)" stroke="currentColor" strokeWidth="1.6" />
        <path d="M1 14V10Q1 5 6 5H41Q46 5 46 10V14Z" />
        <path d="M6 10h9" stroke="var(--card)" strokeWidth="2" strokeLinecap="round" />
        <circle cx="40" cy="10" r="1.5" fill="var(--card)" />
        {count === 1 ? <>
            <rect x="5" y="18" width="37" height="17" rx="2" fill="var(--chart-3)" opacity=".16" />
            <path d="M10 23h14M10 30h26" stroke="var(--chart-3)" strokeWidth="3" strokeLinecap="round" />
        </> : <>
            <rect x="5" y="18" width="16" height={count > 3 ? 7 : 17} rx="2" fill="var(--chart-3)" />
            {count > 3 && <rect x="5" y="28" width="16" height="7" rx="2" opacity=".35" />}
            <rect x="24" y="18" width="18" height={count > 2 ? 7 : 17} rx="2" opacity=".65" />
            {count > 2 && <rect x="24" y="28" width="18" height="7" rx="2" fill="var(--chart-2)" />}
        </>}
    </svg>
}

type CardProps = {
    workspace: WorkspaceSummary
    sources?: PublicDatasource[]
    loadingSources: boolean
    onOpen: (id: string) => void
    choose: ChooseAction
    pending: boolean
}

function WorkspaceBindings({ workspace, sources, loadingSources }: Pick<CardProps, "workspace" | "sources" | "loadingSources">) {
    const { group, datasourceIds, unavailable } = workspace
    const bound = sources?.filter(source => datasourceIds.includes(source.id)) ?? []
    if (unavailable && !group) return null
    return <span className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-nav text-muted-foreground">
        {group && <span className="inline-flex min-w-0 items-center gap-1.5">
            <Folder aria-hidden className="size-4 shrink-0" /><span className="truncate" title={group}>{group}</span>
        </span>}
        {bound.map(source => <span key={source.id} className="inline-flex min-w-0 items-center gap-1.5">
            <EngineMark engine={engineName[source.engine]} size="sm" />
            <span className="truncate" title={source.name}>{source.name}</span>
        </span>)}
        {!unavailable && !bound.length && <span>{loadingSources ? "正在读取数据源…" : "数据源不可用或已移除"}</span>}
    </span>
}

function CardSummary({ workspace, sources, loadingSources }: Pick<CardProps, "workspace" | "sources" | "loadingSources">) {
    const { title, description, componentCount, trashedAt, unavailable } = workspace
    const modified = trashedAt ?? workspace.updatedAt
    return <>
        <span className="flex min-h-8 items-center gap-3 pr-27 @min-[600px]:flex-col @min-[600px]:items-start @min-[600px]:gap-4 @min-[600px]:pr-0">
            {trashedAt || unavailable ? <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground @min-[600px]:size-10">
                {trashedAt ? <Trash2 aria-hidden className="size-5" /> : <Blocks aria-hidden className="size-5" />}
            </span> : <WorkspaceMark count={componentCount} />}
            <span className="line-clamp-2 text-base leading-snug font-semibold wrap-anywhere text-primary @min-[600px]:text-section-title" title={title}>{title}</span>
        </span>
        {unavailable ? <span className="mt-2 text-nav text-destructive">此工作台的保存格式暂时无法读取。</span> :
            description && <span className="mt-2 line-clamp-2 text-nav wrap-anywhere text-muted-foreground @min-[600px]:mt-1.5" title={description}>{description}</span>}
        <WorkspaceBindings workspace={workspace} sources={sources} loadingSources={loadingSources} />
        <span className="mt-auto pt-4 @min-[600px]:pt-5">
            <span className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-label text-muted-foreground @min-[600px]:pt-3.5">
                {!unavailable && <span className="inline-flex items-center gap-1.5">
                    <Blocks aria-hidden className="size-3.5" />{componentCount} 个组件
                </span>}
                <time className="ml-auto tabular-nums" dateTime={modified}>{trashedAt ? "移入于 " : "修改于 "}{formatDateTime(modified)}</time>
            </span>
        </span>
    </>
}

export const WorkspaceCatalogCard = memo(function WorkspaceCatalogCard({ workspace, sources, loadingSources, onOpen, choose, pending }: CardProps) {
    const [logs, setLogs] = useState<LogModule | "loading" | "failed">()
    async function openLogs() {
        if (logs === "loading") return
        setLogs("loading")
        try { setLogs(await import("../log-center/workspace-logs")) }
        catch { setLogs("failed") }
    }
    const WorkspaceLogs = typeof logs === "object" ? logs.default : undefined
    const { title, favorite, trashedAt, unavailable } = workspace
    const summary = <CardSummary workspace={workspace} sources={sources} loadingSources={loadingSources} />
    const surface = "flex h-full w-full flex-col rounded-xl border bg-card p-4 text-left @min-[600px]:p-5 @min-[600px]:pb-4"
    return (
        <li className="relative flex min-w-0 flex-col">
            {trashedAt ? <div className={surface}>{summary}</div> :
                <button type="button" aria-label={title} disabled={unavailable || pending} onClick={() => onOpen(workspace.id)}
                    className={surface + " transition-colors outline-none enabled:cursor-pointer enabled:hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"}>
                    {summary}
                </button>}
            <div className="absolute top-4 right-2.5 flex items-center gap-1 @min-[600px]:top-6 @min-[600px]:right-3.5">
                <Button variant="ghost" size="icon" disabled={pending} aria-busy={logs === "loading"} aria-label={"运行日志 " + title}
                    title="运行日志" onClick={() => void openLogs()} className="text-muted-foreground">
                    <ScrollText aria-hidden className="size-[18px]" />
                </Button>
                {!trashedAt && <Button variant="ghost" size="icon" disabled={pending}
                    aria-label={(favorite ? "取消收藏 " : "收藏 ") + title} title={favorite ? "取消收藏" : "收藏"}
                    onClick={() => choose(workspace, "favorite")}>
                    <Star className={favorite ? "size-[18px] fill-current text-warning" : "size-[18px] text-muted-foreground"} aria-hidden />
                </Button>}
                <WorkspaceMenu workspace={workspace} choose={choose} disabled={pending} />
            </div>
            {logs === "loading" && <span role="status" className="sr-only">正在打开运行日志…</span>}
            {logs === "failed" && <p role="alert" className="mt-1 text-label text-destructive">运行日志加载失败，请刷新页面后重试。</p>}
            {WorkspaceLogs && <WorkspaceLogs id={workspace.id} title={title} close={() => setLogs(undefined)} />}
        </li>
    )
})
