import { toolLabel, outcome, stageLabel } from "../ai/diagnostic-labels"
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
    invalid_reference: "助手引用的表、字段或组件无法确认", missing_step: "助手没有提交所需操作",
    missing_edit: "助手没有提交工作台修改", turn_limit: "已达到本轮处理上限",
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

const activityKind = { tool: "工具调用", model: "模型", reuse: "复用已有结果", system: "系统" }
const activityLabels = new Map(Object.entries({
    ...toolLabel, plan: "规划处理步骤", step: "决定下一步", labels: "整理字段名称", script: "生成显示脚本",
    omitted: "处理记录", repair: "修正方案", split: "重新分项生成", correction: "校验修正", retry: "再次尝试", plan_workspace: "规划工作台", plan_transform: "规划显示脚本", repair_proposal: "修正方案", review_delivery: "复核交付",
    replan: "重新规划", recall_results: "取回本轮资料", name_fields: "命名字段", write_transform: "编写显示脚本", validation: "校验方案",
}))
const activityResults = new Map(Object.entries({
    ...outcome, repair: "修正中", same_request: "请求相同", same_result: "结果相同",
    empty_page: "本页为空", validated: "已校验", same_failure: "错误相同", correction: "需要修正", retry: "重试", failed: "未完成", omitted: "部分步骤已省略",
    call: "请求工具", metadata: "返回结构", question: "请求补充", finish: "已返回回复",
    invalid: "响应无效", error: "失败", script: "提出脚本方案", reuse: "已复用",
}))

export function AssistantActivityList({ activity }: { activity?: AssistantActivity[] }) {
    if (!activity?.length) return null
    const tools = [...new Set(activity.filter(step => step.kind === "tool").map(step => activityLabels.get(step.tool) ?? step.tool))]
    const omitted = activity.some(step => step.code === "omitted")
    const summary = tools.length ? tools : [...new Set(activity.filter(step => step.code !== "omitted").map(step => activityKind[step.kind]))]
    return <details className="mb-1 min-w-0 text-caption leading-5 text-muted-foreground wrap-anywhere">
        <summary className="w-fit cursor-pointer hover:text-foreground">
            处理过程{summary.length > 0 && " · " + summary.join("、")}{omitted && " · 已省略部分步骤"}
        </summary>
        <ol aria-label="本轮处理过程" className="my-1 max-h-64 space-y-1 overflow-auto border-l pl-3 tabular-nums">
            {activity.map(({ kind, tool, code, elapsedMs }, index) => (
                <li key={index}>
                    {activityKind[kind]} · {activityLabels.get(tool) ?? tool}
                    {activityLabels.has(tool) && <> <code>{tool}</code></>} · {activityResults.get(code) ?? code}
                    {elapsedMs !== undefined && <> · {elapsedMs} ms</>}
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
    if (!data || !last || isError) return <span className="text-caption text-muted-foreground">正在处理…</span>
    const current = data.adjustingFilters ? "正在调整筛选条件…" : stageLabel[last.stage]
    return (
        <span className="text-caption text-muted-foreground" data-assistant-stage={last.stage}>
            {data.state === "running" ? current : stateLabel[data.state]} · {data.elapsedMs} ms
            {!!data.toolsOmitted && <span className="block">已省略较早的 {data.toolsOmitted} 次操作</span>}
            {data.tools.map((tool, index) => <span key={index} className="block wrap-anywhere">
                {toolLabel[tool.tool]} · {outcome[tool.code]} · {tool.elapsedMs} ms <code>{tool.tool}</code>
            </span>)}
        </span>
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
                    {!!data.toolsOmitted && <li className="text-muted-foreground">已省略较早的 {data.toolsOmitted} 次操作</li>}
                    {data.tools.map(({ tool, code, elapsedMs }, i) => (
                        <li className="flex justify-between gap-2" key={i}>{toolLabel[tool]} · {outcome[code]}<span>{elapsedMs} ms</span></li>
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
