import { activityKind, activityLabels, activityResult, activitySummary, toolLabel, stageLabel, toolOutcome } from "../ai/diagnostic-labels"
import { useQuery } from "@tanstack/react-query"
import { Activity } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { readTurnDiagnostics } from "@/services/api/ai"
import { browserSession } from "@/services/api/session-lifecycle"
import type { AssistantDiagnostics } from "@shared/schemas/assistant-diagnostics"
import type { AssistantActivity } from "@shared/schemas/assistant-turn"
import type { AssistantError } from "@shared/schemas/assistant-error"
import type { BlockedReason } from "@shared/schemas/assistant-trace"

type Run = Pick<AssistantDiagnostics, "requestId" | "traceId">
const stateLabel = {
    running: "处理中", succeeded: "已返回处理结果", question: "等待补充", blocked: "任务未完成", failed: "未完成", cancelled: "已取消",
    answer: "已返回说明", partial: "部分完成",
}
const reasonLabel: Record<BlockedReason, string> = {
    validation: "生成的方案未通过检查", invalid_step: "助手未能生成有效的操作",
    invalid_reference: "助手引用的表、字段或组件无法确认", missing_step: "尚未交付所需操作",
    missing_edit: "尚未交付工作台修改", turn_limit: "已达到本轮处理上限",
    repeat_read: "多次查看了相同的信息，仍未得到结果", no_progress: "尝试修正后仍未完成",
}
function useRun(requestId: string, traceId?: string, enabled = true) {
    return useQuery({
        queryKey: ["assistant-diagnostics", browserSession.generation, requestId, traceId],
        queryFn: ({ signal }) => readTurnDiagnostics(requestId, traceId, signal),
        retry: false, gcTime: 0, enabled,
        refetchOnWindowFocus: false, refetchOnReconnect: false,
        refetchInterval: ({ state }) => !traceId && (!state.data || state.data.state === "running") ? 1200 : false,
    })
}

export function AssistantActivityList({ activity }: { activity?: AssistantActivity[] }) {
    if (!activity?.length) return null
    return <details className="mb-1 min-w-0 text-caption leading-5 text-muted-foreground wrap-anywhere">
        <summary className="w-fit cursor-pointer hover:text-foreground">
            {activitySummary(activity)}
        </summary>
        <ol aria-label="本轮处理过程" className="my-1 max-h-64 space-y-1 overflow-auto border-l pl-3 tabular-nums">
            {activity.map((step, index) => (
                <li key={index}>
                    {activityKind[step.kind]} · {activityLabels.get(step.tool) ?? toolLabel.unknown_tool}
                    {activityLabels.has(step.tool) && <> <code>{step.tool}</code></>} · {activityResult(step)}
                    {step.elapsedMs !== undefined && <> · {step.elapsedMs} ms</>}
                </li>
            ))}
        </ol>
    </details>
}

export function PendingAssistantRun({ requestId }: { requestId: string }) {
    const [enabled, setEnabled] = useState(false)
    useEffect(() => {
        const timer = setTimeout(() => setEnabled(true), 650)
        return () => clearTimeout(timer)
    }, [])
    const { data, isError } = useRun(requestId, undefined, enabled)
    const last = data?.stages.at(-1)
    if (!data || !last || isError) return <span className="text-caption text-muted-foreground">正在等待助手响应…</span>
    const current = data.adjustingFilters ? "正在调整筛选条件…" : stageLabel[last.stage]
    const latest = data.tools.at(-1)
    return (
        <div className="min-w-0 flex-1 text-caption leading-5 text-muted-foreground wrap-anywhere" data-assistant-stage={last.stage}>
            <p>{data.state === "running" ? current : stateLabel[data.state]} · {data.elapsedMs} ms</p>
            {latest && <p>最近结果 · {toolLabel[latest.tool]} · {toolOutcome(latest)} · {latest.elapsedMs} ms</p>}
            {data.tools.length > 1 && <details>
                <summary className="w-fit cursor-pointer hover:text-foreground">查看工具记录（{data.tools.length} 次）</summary>
                <ol aria-label="本轮工具记录" className="mt-1 max-h-40 space-y-1 overflow-auto border-l pl-2 tabular-nums">
                    {data.tools.map((tool, index) => <li key={index}>
                        {index + 1}. {toolLabel[tool.tool]} · {toolOutcome(tool)} · {tool.elapsedMs} ms <code>{tool.tool}</code>
                    </li>)}
                </ol>
            </details>}
        </div>
    )
}

function Report({ requestId, traceId }: Run) {
    const { data, isError } = useRun(requestId, traceId)
    if (isError) return <p>本轮详情已过期或暂时不可用。</p>
    if (!data) return <p>读取中…</p>
    return (
        <>
            <p>{stateLabel[data.state]} · 总耗时 {data.elapsedMs} ms</p>
            {data.reason && <p>{reasonLabel[data.reason]}</p>}
            <ol className="space-y-1 border-t pt-2">
                {data.stages.map(({ stage, elapsedMs }, i) => (
                    <li className="flex justify-between gap-2" key={i}>{stageLabel[stage]}<span>{elapsedMs} ms</span></li>
                ))}
            </ol>
            {data.tools.length > 0 && (
                <ol className="space-y-1 border-t pt-2">
                    {data.tools.map((step, i) => (
                        <li className="flex justify-between gap-2" key={i}>{toolLabel[step.tool]} · {toolOutcome(step)}<span className="shrink-0">{step.elapsedMs} ms</span></li>
                    ))}
                </ol>
            )}
        </>
    )
}

export function AssistantRunDetails(run: Run) {
    return (
        <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="icon-xs" className="ml-1 align-middle"
                aria-label="本轮处理详情" title="本轮处理详情" />}>
                <Activity />
            </PopoverTrigger>
            <PopoverContent className="max-h-[min(70dvh,var(--available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto text-caption tabular-nums">
                <PopoverTitle>AI 处理详情</PopoverTitle>
                <Report {...run} />
                <p className="select-all text-muted-foreground wrap-anywhere">链路编号 {run.traceId}</p>
            </PopoverContent>
        </Popover>
    )
}

export function AssistantDiagnostic({ diagnostic }: { diagnostic?: AssistantError }) {
    if (!diagnostic) return null
    return (
        <details className="mt-1 min-w-0 text-caption wrap-anywhere">
            <summary className="w-fit cursor-pointer underline-offset-2 hover:underline">查看失败详情</summary>
            <p>{stageLabel[diagnostic.stage]}{diagnostic.retryable && diagnostic.action === "retry" ? " · 可重试" : ""}</p>
            <p className="select-all">链路编号 {diagnostic.traceId}</p>
            {diagnostic.requestId && <AssistantRunDetails requestId={diagnostic.requestId} traceId={diagnostic.traceId} />}
        </details>
    )
}
