import { useQuery } from "@tanstack/react-query"
import { Activity } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { readTurnDiagnostics } from "@/services/api/ai"
import { browserSession } from "@/services/api/session-lifecycle"
import type { AssistantDiagnostics } from "@shared/schemas/assistant-diagnostics"
import type { AssistantError } from "@shared/schemas/assistant-error"

type Run = Pick<AssistantDiagnostics, "requestId" | "traceId">
type Tool = AssistantDiagnostics["tools"][number]
const stateLabel = { running: "处理中", succeeded: "已完成", failed: "未完成", cancelled: "已取消" }
const toolLabel: Record<Tool["tool"], string> = {
    list_datasets: "查看数据目录", describe_dataset: "读取表结构", list_workspace_capabilities: "查看组件能力",
    list_api_actions: "查看 API 操作", get_business_rules: "读取业务规则", propose_business_rule: "建议业务规则",
    describe_workspace: "读取工作台", propose_workspace: "生成工作台", query_dataset: "准备查询",
    propose_sql: "生成查询方案", validate_query: "校验查询", unknown_tool: "未识别的工具",
}
const outcome: Record<Tool["code"], string> = {
    ok: "成功", scope_restricted: "权限受限", invalid_input: "输入无效", output_limit: "输出超限",
    budget_exhausted: "次数超限", unavailable: "不可用", invalid_draft: "方案无效",
}

const stageLabel: Record<AssistantError["stage"], string> = {
    access: "访问检查", input: "检查请求", configuration: "读取配置", sources: "读取数据源",
    model: "请求模型", tool: "调用工具", validation: "校验方案", delivery: "返回结果", internal: "应用服务",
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

export function PendingAssistantRun({ requestId }: { requestId: string }) {
    const [enabled, setEnabled] = useState(false)
    useEffect(() => {
        const timer = setTimeout(() => setEnabled(true), 650)
        return () => clearTimeout(timer)
    }, [])
    const { data, isError } = useRun(requestId, undefined, enabled)
    const last = data?.stages.at(-1)
    if (!data || !last || isError) return <span className="text-caption text-muted-foreground">正在处理…</span>
    const tool = data.tools.at(-1)
    return (
        <span className="text-caption text-muted-foreground" data-assistant-stage={last.stage}>
            {data.state === "running" ? stageLabel[last.stage] : stateLabel[data.state]} · {data.elapsedMs} ms
            {tool && <span className="block">{toolLabel[tool.tool]} · {outcome[tool.code]} · {tool.elapsedMs} ms</span>}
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
            <ol className="space-y-1 border-t pt-2">
                {data.stages.map(({ stage, elapsedMs }, i) => (
                    <li className="flex justify-between gap-2" key={i}>{stageLabel[stage]}<span>{elapsedMs} ms</span></li>
                ))}
            </ol>
            {data.tools.length > 0 && (
                <ol className="space-y-1 border-t pt-2">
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
                <p className="select-all text-muted-foreground wrap-anywhere">请求编号 {run.traceId}</p>
            </PopoverContent>
        </Popover>
    )
}

export function AssistantDiagnostic({ diagnostic }: { diagnostic?: AssistantError }) {
    if (!diagnostic) return null
    return (
        <details className="mt-1 min-w-0 text-caption wrap-anywhere">
            <summary className="w-fit cursor-pointer underline-offset-2 hover:underline">查看失败详情</summary>
            <p>{stageLabel[diagnostic.stage]} · {diagnostic.error}</p>
            <p className="select-all">请求编号 {diagnostic.traceId}</p>
            {diagnostic.requestId && <AssistantRunDetails requestId={diagnostic.requestId} traceId={diagnostic.traceId} />}
        </details>
    )
}
