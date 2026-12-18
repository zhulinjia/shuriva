import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, ChevronLeft, ChevronRight, Info, RefreshCw, Terminal, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { listLogs } from "@/services/api/log-center"
import { browserSession } from "@/services/api/session-lifecycle"
import type { LogFilter, LogPage } from "@shared/schemas/log-center"
import { AppliedFilters, LogFilters } from "./log-filters"
import { LogConsole } from "./log-console"
import { logLines } from "./log-lines"

function LogInfo({ data }: { data?: LogPage }) {
    return <Popover>
        <PopoverTrigger render={<Button variant="ghost" size="icon-sm" aria-label="日志说明" className="text-muted-foreground" />}>
            <Info />
        </PopoverTrigger>
        <PopoverContent align="start" className="gap-1.5 p-4 text-nav leading-relaxed">
            <PopoverTitle>日志说明</PopoverTitle>
            <p>记录 AI、查询、操作和浏览器运行异常，仅保留脱敏摘要。实际写入结果以操作记录为准。</p>
            <p>本页事件按本地时间排列，最新事件在底部。点击请求编号可复制完整编号。AI 请求还可查看用量和同一对话。</p>
            <p>组件显示当前名称，无法读取时显示短编号。Token 用量依次为输入和输出。</p>
            {data && <p>保留 {data.days} 天，最多 {data.capacity.toLocaleString()} 次 AI 请求和 {data.eventCapacity.toLocaleString()} 条其他事件。</p>}
        </PopoverContent>
    </Popover>
}

type View = { filter: LogFilter; pages: string[] }

function hasFilter(filter: LogFilter) {
    return Object.values(filter).some(value => value !== undefined)
}

function preparePage(page: LogPage) {
    return { ...page, lines: logLines(page.items, page.components) }
}

export default function WorkspaceLogs({ id, title, close }: { id: string; title: string; close: () => void }) {
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent showCloseButton={false} className="h-[90dvh] w-[94vw] grid-cols-1 grid-rows-[minmax(0,1fr)] gap-3 p-3 transition-none sm:max-w-6xl sm:p-5">
            <DialogDescription className="sr-only">仅显示当前工作台的 AI、查询、操作及运行事件。</DialogDescription>
            <LogView key={id} title={title} scope={id} />
        </DialogContent>
    </Dialog>
}

function LogView({ title, scope }: { title: string; scope: string }) {
    const [{ filter, pages }, setView] = useState<View>({ filter: {}, pages: [] })
    const [previous, setPrevious] = useState<View>()
    const [filterKey, setFilterKey] = useState(0)
    const before = pages.at(-1)
    const query = useQuery({
        queryKey: ["logs", browserSession.generation, scope, filter, before],
        queryFn: ({ signal }) => listLogs(scope, { ...filter, before }, signal),
        select: preparePage,
        retry: false, gcTime: 0, refetchOnWindowFocus: false,
        placeholderData: last => last,
    })
    const { data, isError, isFetching, isPlaceholderData, isPaused } = query
    const ready = data && !isError && !isPlaceholderData ? data : undefined
    function apply(next: LogFilter) {
        setView({ filter: next, pages: [] })
    }
    function reset() {
        setFilterKey(key => key + 1)
        apply({})
    }
    function thread(conversationId: string) {
        setPrevious({ filter, pages })
        apply({ conversationId })
    }
    return (
        <div className="@container flex h-full min-h-0 w-full flex-col gap-3 overflow-auto">
            <header className="flex min-w-0 items-center gap-1">
                <DialogTitle className="truncate" title={title}>工作台日志 · {title}</DialogTitle>
                <LogInfo data={data} />
                <Button variant="ghost" size="icon-sm" aria-label="刷新" title="刷新" disabled={isFetching}
                    className="ml-auto" onClick={() => void query.refetch()}>
                    <RefreshCw className={isFetching ? "animate-spin" : ""} />
                </Button>
                <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label="关闭日志" />}>
                    <X />
                </DialogClose>
            </header>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                {previous ? <>
                    <span className="mr-auto text-nav text-muted-foreground">同一对话 · {filter.conversationId?.slice(0, 8)}</span>
                    <Button variant="outline" onClick={() => { setView(previous); setPrevious(undefined) }}>
                        <ArrowLeft />{hasFilter(previous.filter) ? "返回筛选结果" : "查看全部日志"}
                    </Button>
                </> : <LogFilters key={filterKey} filter={filter} models={data?.models ?? []} apply={apply} />}
            </div>
            {!previous && <AppliedFilters filter={filter} apply={apply} reset={reset} />}
            {data?.writeFailed && <p role="alert" className="text-warning">最近有日志写入失败，记录可能不完整。请检查磁盘和目录权限。</p>}
            {isPaused && <p role="status" className="text-warning">网络已断开，恢复连接后将重新读取日志。</p>}
            <div className="flex min-h-40 flex-1 flex-col overflow-hidden rounded-lg bg-slate-950 text-slate-200" aria-busy={isFetching}>
                {isError ? <p role="alert" className="m-auto p-6">日志暂时不可用，请刷新重试。</p>
                    : !ready ? <p role="status" className="m-auto">{isPaused ? "等待连接" : "正在读取…"}</p>
                    : !ready.items.length ? <div className="m-auto flex flex-col items-center gap-2 text-sm">
                        <p role="status">{hasFilter(filter) ? "没有符合条件的运行日志" : "暂无运行日志"}</p>
                        {hasFilter(filter) && !previous && <Button variant="link" className="text-sky-300" onClick={reset}>清空筛选</Button>}
                    </div>
                    : <LogConsole lines={ready.lines} workspace={title} thread={previous ? undefined : thread} />}
                <footer className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-1 border-t border-slate-700 bg-slate-900 px-3 text-label text-slate-300">
                    <span className="flex items-center gap-2 tabular-nums">
                        <Terminal className="size-4 text-slate-400" aria-hidden />
                        {ready && `${ready.items.length} 次请求 · ${ready.lines.length} 行`}
                    </span>
                    {(pages.length > 0 || ready?.next) && <div className="flex items-center gap-2">
                        <Button variant="ghost" size="xs" className="hover:bg-white/10 hover:text-white" disabled={!ready?.next || isFetching}
                            onClick={() => { if (ready?.next) setView({ filter, pages: [...pages, ready.next] }) }}>
                            <ChevronLeft />更早
                        </Button>
                        第 {pages.length + 1} 页
                        <Button variant="ghost" size="xs" className="hover:bg-white/10 hover:text-white" disabled={!pages.length || isFetching}
                            onClick={() => setView({ filter, pages: pages.slice(0, -1) })}>
                            较新<ChevronRight />
                        </Button>
                    </div>}
                </footer>
            </div>
        </div>
    )
}
