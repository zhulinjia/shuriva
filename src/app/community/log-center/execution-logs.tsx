import { useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, ChevronLeft, ChevronRight, MessagesSquare } from "lucide-react"
import { Link, useNavigate, useSearchParams } from "react-router"
import type { AgentLogFilter } from "@shared/schemas/agent-log"
import { uuidSchema } from "@shared/schemas/identifiers"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { Button } from "@/components/ui/button"
import { listExecutions } from "@/services/api/agent-log"
import { browserSession } from "@/services/api/session-lifecycle"
import { MobileNavigation } from "../layout/community-sidebar"
import { executionLocation } from "../navigation"
import { onSourceScopeReset } from "../queries"
import { ExecutionDetail } from "./execution-detail"
import { ExecutionFilters } from "./execution-filters"
import { ExecutionResult, RefreshLogs } from "./execution-summary"
import { localTime, modelLabel, surfaceLabel, workspaceName } from "./log-labels"

type ListView = { filter: AgentLogFilter; pages: string[] }

export default function ExecutionLogs({ workspaces }: { workspaces: readonly WorkspaceSummary[] }) {
    const navigate = useNavigate()
    const [params] = useSearchParams()
    const trace = params.get("trace")
    const [view, setView] = useState<ListView>({ filter: {}, pages: [] })
    const names = new Map(workspaces.map(item => [item.id, item.title]))
    const client = useQueryClient()
    useEffect(() => onSourceScopeReset(owner => {
        if (owner === client) void client.resetQueries({ queryKey: ["agent-log"] })
    }), [client])
    function thread(conversationId: string) {
        setView({ filter: { conversationId }, pages: [] })
        if (trace !== null) void navigate(executionLocation())
    }
    return <div className="@container mx-auto flex max-w-7xl flex-col gap-5 p-4 sm:p-6 lg:p-8">
        <header className="flex flex-wrap items-center gap-2">
            <MobileNavigation />
            <h1 className="text-2xl font-semibold">AI 执行日志</h1>
            {trace !== null && <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void navigate(executionLocation())}>
                <ArrowLeft />返回列表
            </Button>}
        </header>
        {trace === null ? <ExecutionList view={view} setView={setView} workspaces={workspaces} names={names} thread={thread} />
            : uuidSchema.safeParse(trace).success
                ? <ExecutionDetail key={trace} traceId={trace.toLowerCase()} names={names} thread={thread} />
                : <p role="alert" className="text-sm text-destructive">链路编号无效，请返回列表重新选择。</p>}
    </div>
}

function ExecutionList({ view, setView, workspaces, names, thread }: {
    view: ListView
    setView: (view: ListView) => void
    workspaces: readonly WorkspaceSummary[]
    names: Map<string, string>
    thread: (conversationId: string) => void
}) {
    const { pages, filter } = view
    const before = pages.at(-1)
    const query = useQuery({
        queryKey: ["agent-log", browserSession.generation, "list", filter, before],
        queryFn: ({ signal }) => listExecutions({ ...filter, before }, signal),
        gcTime: 0, retry: false, refetchOnWindowFocus: false,
    })
    const { data, isError, isFetching, isPaused } = query
    const filtered = Object.values(filter).some(value => value !== undefined)
    const apply = (next: AgentLogFilter) => setView({ filter: next, pages: [] })
    return <>
        <div className="-mt-2 flex flex-wrap items-center justify-between gap-2 text-nav text-muted-foreground">
            <p>{data && `保留 ${data.days} 天。 `}按本地时间从新到旧排列，包含未保存、失败和中断的请求。</p>
            <RefreshLogs busy={isFetching} refresh={() => void query.refetch()} />
        </div>
        <ExecutionFilters key={JSON.stringify(filter)} filter={filter} apply={apply} workspaces={workspaces} />
        {data?.writeFailed && <p role="alert" className="text-sm text-warning">最近有日志写入失败，记录可能不完整。请检查磁盘和目录权限。</p>}
        {isError ? <p role="alert" className="text-sm text-destructive">执行日志读取失败，请检查连接后刷新重试。</p>
            : isPaused ? <p role="status">网络已断开，恢复连接后将重新读取日志。</p>
            : !data ? <p role="status">正在读取执行日志…</p>
            : !data.items.length ? <div className="flex flex-col items-center gap-2 border-y py-14 text-sm text-muted-foreground">
                <p role="status">{filtered ? "没有符合条件的执行日志" : "暂无 AI 执行日志"}</p>
                {filtered && <Button variant="link" onClick={() => apply({})}>清空筛选</Button>}
            </div>
            : <ol aria-label="AI 执行记录" aria-busy={isFetching} className="divide-y overflow-hidden rounded-xl border bg-card">
                {data.items.map(item => <li key={item.traceId} className="flex min-w-0 flex-wrap items-center gap-x-3 p-3 hover:bg-muted/50 sm:px-4">
                    <Link to={executionLocation(item.traceId)} aria-label={"查看执行明细 " + item.traceId}
                        className="grid min-w-0 flex-1 items-center gap-2 rounded-md text-sm wrap-anywhere hover:text-primary @min-[780px]:grid-cols-[1fr_1fr_12rem]">
                        <span className="grid gap-1">
                            <span className="font-medium">{surfaceLabel(item)} · {workspaceName(item.workspaceId, names)}</span>
                            <span className="text-label text-muted-foreground tabular-nums">{localTime(item.startedAt)} · {item.elapsedMs} ms</span>
                        </span>
                        <ExecutionResult report={item} />
                        <span className="grid gap-1 text-label text-muted-foreground">
                            <span>{modelLabel(item)} · <span title={item.requestId}>#{item.requestId.slice(0, 8)}</span></span>
                            <span>模型 {item.calls} 次 · 工具 {item.tools} 次</span>
                        </span>
                    </Link>
                    <div className="flex w-full flex-wrap items-center justify-between gap-1 pt-2 @min-[780px]:w-auto @min-[780px]:pt-0">
                        <Button variant="ghost" size="sm" title={"按此对话筛选 " + item.conversationId}
                            onClick={() => thread(item.conversationId)}>
                            <MessagesSquare />对话 {item.conversationId.slice(0, 8)}
                        </Button>
                        <Link to={executionLocation(item.traceId)} className="flex items-center rounded-md px-1 text-nav text-primary hover:underline">
                            明细<ChevronRight aria-hidden className="size-3.5" />
                        </Link>
                    </div>
                </li>)}
            </ol>}
        {(pages.length > 0 || data?.next) && <nav aria-label="日志翻页" className="flex flex-wrap items-center justify-end gap-3 text-nav">
            <Button variant="outline" disabled={!pages.length || isFetching} onClick={() => setView({ filter, pages: pages.slice(0, -1) })}>
                <ChevronLeft />较新
            </Button>
            第 {pages.length + 1} 页
            <Button variant="outline" disabled={!data?.next || isFetching || isError}
                onClick={() => { if (data?.next) setView({ filter, pages: [...pages, data.next] }) }}>更早<ChevronRight />
            </Button>
        </nav>}
    </>
}
