import { useInfiniteQuery } from "@tanstack/react-query"
import { ChevronDown, MessagesSquare } from "lucide-react"
import type { AgentLogSummary } from "@shared/schemas/agent-log"
import { Button } from "@/components/ui/button"
import { readExecution } from "@/services/api/agent-log"
import { ApiError } from "@/services/api/http"
import { browserSession } from "@/services/api/session-lifecycle"
import { ExecutionEvents } from "./execution-events"
import { ExecutionResult, RefreshLogs } from "./execution-summary"
import { CopyId } from "./log-details"
import { localTime, providers, surfaceLabel, tokenDetails, workspaceName } from "./log-labels"

function Overview({ report, names, thread }: {
    report: AgentLogSummary
    names: Map<string, string>
    thread: (conversationId: string) => void
}) {
    const tokens = tokenDetails(report)
    return <section aria-label="本轮概况" className="grid min-w-0 gap-3 border-y py-4 text-nav wrap-anywhere">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-base font-medium">{surfaceLabel(report)} · {workspaceName(report.workspaceId, names)}</h3>
            <ExecutionResult report={report} />
        </div>
        <div className="grid min-w-0 gap-x-4 gap-y-3 @min-[830px]:grid-cols-2">
            <div className="grid min-w-0 content-start justify-items-start gap-2">
                <CopyId name="请求" value={report.requestId} />
                <CopyId name="链路" value={report.traceId} />
                <CopyId name="对话" value={report.conversationId} />
                {report.workspaceId && <CopyId name="工作台" value={report.workspaceId} />}
                <Button size="sm" variant="outline" onClick={() => thread(report.conversationId)}>
                    <MessagesSquare />查看同一对话
                </Button>
            </div>
            <div className="space-y-1.5 leading-relaxed text-muted-foreground tabular-nums">
                <p>{localTime(report.startedAt)} · {report.elapsedMs} ms</p>
                <p>{providers[report.provider]} · 模型指纹 <code>{report.model}</code></p>
                <p>模型调用 {report.calls} 次 · 工具调用 {report.tools} 次 · 请求 {report.bytes.toLocaleString()} B</p>
                <p>输入 {report.inputTokens ?? "未知"} / 输出 {report.outputTokens ?? "未知"} Token</p>
                {tokens && <p>{tokens}</p>}
                {report.repair !== "none" && <p>{report.repair === "accepted" ? "自动修正已通过" : "已尝试自动修正"}</p>}
            </div>
        </div>
        {!report.detailed && <p role="status" className="text-warning">旧版日志仅保留当时记录的事件摘要，无法还原未记录的内容。</p>}
        {report.incomplete && <p role="status" className="text-warning">部分事件未记录，统计可能不完整。</p>}
        {report.state === "running" && <p role="status">本轮仍在执行，刷新可查看最新进度。</p>}
    </section>
}

export function ExecutionDetail({ traceId, names, thread }: {
    traceId: string
    names: Map<string, string>
    thread: (conversationId: string) => void
}) {
    const query = useInfiniteQuery({
        queryKey: ["agent-log", browserSession.generation, "execution", traceId],
        queryFn: ({ pageParam, signal }) => readExecution(traceId, pageParam, signal),
        initialPageParam: undefined as number | undefined,
        getNextPageParam: page => page.next,
        gcTime: 0, retry: false, refetchOnWindowFocus: false,
    })
    const { data, isFetching, hasNextPage, isPaused, error } = query
    const summary = data?.pages.at(-1)?.summary
    const missing = error instanceof ApiError && error.status === 404
    return <>
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">本轮执行明细</h2>
            <RefreshLogs busy={isFetching} refresh={() => void query.refetch()} />
        </div>
        {error ? <p role="alert" className="text-sm text-destructive">
            {missing ? "未找到该轮执行记录，可能已经过期。请返回列表核对。"
                : "执行明细读取失败，请检查连接和访问权限后刷新重试。"}
        </p> : isPaused ? <p role="status">网络已断开，恢复连接后将重新读取明细。</p>
            : !data || !summary ? <p role="status">正在读取执行明细…</p> : <>
                <Overview report={summary} names={names} thread={thread} />
                {summary.detailed && <p className="text-nav leading-relaxed text-muted-foreground">
                    时间从本轮开始计算。展开事件可查看和复制经授权的内容。受保护的值以「已隐藏」或同轮引用代替。
                </p>}
                <ExecutionEvents entries={data.pages.flatMap(page => page.entries)} startedAt={summary.startedAt} more={hasNextPage} />
                {hasNextPage && <Button className="self-center" variant="outline" disabled={isFetching}
                    onClick={() => void query.fetchNextPage()}>
                    <ChevronDown />{query.isFetchingNextPage ? "正在加载…" : "加载更多事件"}
                </Button>}
            </>}
    </>
}
