import type { AssistantError } from "@shared/schemas/assistant-error"

const stageLabel: Record<AssistantError["stage"], string> = {
    access: "访问检查", input: "检查请求", configuration: "读取配置", sources: "读取数据源",
    model: "请求模型", tool: "调用工具", validation: "校验方案", delivery: "返回结果", internal: "应用服务",
}

export function AssistantDiagnostic({ diagnostic }: { diagnostic?: AssistantError }) {
    if (!diagnostic) return null
    return (
        <details className="mt-1 min-w-0 text-caption wrap-anywhere">
            <summary className="w-fit cursor-pointer underline-offset-2 hover:underline">查看失败详情</summary>
            <p>{stageLabel[diagnostic.stage]} · {diagnostic.error}</p>
            <p className="select-all">请求编号 {diagnostic.traceId}</p>
        </details>
    )
}
