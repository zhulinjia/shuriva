import { useState } from "react"
import { Copy, MessagesSquare } from "lucide-react"
import type { LogEntry } from "@shared/schemas/log-center"
import { eventSummary, kindLabels } from "./event-labels"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { localTime, providers, reviewPhaseLabel, surfaceLabel, tokenDetails } from "./log-labels"
import type { LogLine } from "./log-lines"

function CopyId({ name, value }: { name: string; value: string }) {
    const [feedback, setFeedback] = useState("")
    async function copy() {
        try {
            await navigator.clipboard.writeText(value)
            setFeedback("已复制")
        } catch {
            setFeedback("请手动复制")
        }
    }
    return <button type="button" className="flex flex-wrap items-center gap-x-1.5 text-left hover:text-primary hover:underline"
        aria-label={"复制" + name + "编号"} onClick={copy}>
        {name} <span className="min-w-0 font-mono select-all">{value}</span>
        <Copy className="size-3" aria-hidden /><span role="status">{feedback}</span>
    </button>
}

type RequestProps = { report: LogEntry; workspace: string; thread?: (id: string) => void }

function RequestInfo({ report, workspace, thread }: RequestProps) {
    if (report.kind !== "ai") return <PopoverContent className="w-[min(24rem,calc(100vw-2rem))] gap-2 p-4 text-label wrap-anywhere">
        <PopoverTitle>{kindLabels[report.kind]} · {workspace}</PopoverTitle>
        <p>{eventSummary(report)}</p>
        {report.kind === "runtime" && report.parentRequestId && <CopyId name="关联查询" value={report.parentRequestId} />}
        <span>{localTime(report.startedAt)} · {report.kind === "runtime" ? "浏览器上报" : report.elapsedMs + " ms"}</span>
        <CopyId name="请求" value={report.requestId} />
        {report.workspaceId && <CopyId name="工作台" value={report.workspaceId} />}
    </PopoverContent>
    const context = report.events.find(({ event }) => event.kind === "context")?.event
    const details = tokenDetails(report)
    const review = report.reviewUsage
    return <PopoverContent className="max-h-[min(90dvh,var(--available-height))] w-[min(24rem,calc(100vw-2rem))] gap-2 overflow-y-auto p-4 text-label wrap-anywhere">
        <PopoverTitle className="text-sm font-semibold">{surfaceLabel(report)} · {workspace}</PopoverTitle>
        <span>{localTime(report.startedAt)} · {report.elapsedMs} ms</span>
        <CopyId name="请求" value={report.requestId} />
        <CopyId name="链路" value={report.traceId} />
        <CopyId name="对话" value={report.conversationId} />
        {report.workspaceId && <CopyId name="工作台" value={report.workspaceId} />}
        <div className="space-y-1 border-t pt-2 text-muted-foreground">
            <p>{providers[report.provider]} · {report.model} · 模型调用 {report.calls} 次 · 工具调用 {report.tools} 次</p>
            <p>输入 {report.inputTokens ?? "未知"} / 输出 {report.outputTokens ?? "未知"} Token · {report.bytes} B</p>
            {report.correctionUsage && <p>局部修复 {report.correctionUsage.local} 次 · 完整重提 {report.correctionUsage.resubmit} 次
                · 修复期间调用 {report.correctionUsage.calls} 次 · 输入 {report.correctionUsage.inputTokens ?? "未知"}
                {" / 输出 "}{report.correctionUsage.outputTokens ?? "未知"} Token</p>}
            {review && (["initial", "local"] as const).map(phase => {
                const usage = review[phase]
                return usage.calls > 0 && <p key={phase}>{reviewPhaseLabel[phase]} {usage.calls} 次 · 共 {usage.items} 项 · {usage.elapsedMs} ms
                    {" · 输入 "}{usage.inputTokens ?? "未知"} / 输出 {usage.outputTokens ?? "未知"} Token</p>
            })}
            {details && <p>{details}</p>}
            <p>程序 {report.release} · 提示词 {report.promptVersion} · 工具 {context?.kind === "context" ? context.toolsVersion : "未记录"}
                {report.instance && " · 服务启动标识 " + report.instance}</p>
        </div>
        {thread && <button type="button" onClick={() => thread(report.conversationId)}
            className="inline-flex items-center gap-1 self-start text-nav text-primary hover:underline">
            <MessagesSquare aria-hidden className="size-3.5" />查看同一对话
        </button>}
    </PopoverContent>
}

const colors = { INFO: "text-teal-300", WARN: "text-amber-300", ERROR: "text-red-300" }

export function LogRow({ line, workspace, thread }: Omit<RequestProps, "report"> & { line: LogLine }) {
    const { time, level, category, message, extra, report } = line
    const stamp = localTime(time)
    const shortId = report.requestId.slice(0, 8)
    const label = report.kind === "ai" ? "AI · " + category : category
    return <div className={cn(
        "grid grid-cols-[auto_1fr_auto] items-baseline gap-x-1.5 px-2 py-1 text-label leading-5 wrap-anywhere hover:bg-white/5",
        "@min-[380px]:gap-x-3 @min-[380px]:px-3 @min-[380px]:text-nav",
        "@min-[680px]:px-4 @min-[680px]:py-0.5",
        "@min-[680px]:grid-cols-[auto_2.75rem_5rem_5rem_1fr]",
        level === "ERROR" && "bg-red-400/10", level === "WARN" && "bg-amber-300/5",
    )}>
        <time className="text-slate-400" dateTime={new Date(time).toISOString()} title={stamp}>
            <span className="@max-[900px]:hidden">{stamp.slice(0, 11)}</span>{stamp.slice(11)}
        </time>
        <span className={cn("font-semibold", colors[level])}>{level}</span>
        <Popover>
            <PopoverTrigger title={"查看请求信息 " + report.requestId} aria-label={"请求信息 " + shortId}
                className="justify-self-start text-sky-300 hover:underline focus-visible:outline-sky-300">#{shortId}</PopoverTrigger>
            <RequestInfo report={report} workspace={workspace} thread={thread} />
        </Popover>
        <span className="font-sans text-slate-400 @max-[680px]:hidden">{label}</span>
        <div className="col-span-full min-w-0 font-sans whitespace-pre-wrap tabular-nums @min-[680px]:col-span-1">
            <span className="mr-2 text-slate-400 @min-[680px]:hidden">{label}</span>
            <span className={cn("text-sm", level !== "INFO" && colors[level])}>{message}</span>
            {extra && <span className="text-slate-400">  {extra}</span>}
        </div>
    </div>
}
