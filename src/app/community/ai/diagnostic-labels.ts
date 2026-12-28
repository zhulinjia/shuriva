import type { AssistantDiagnostics } from "@shared/schemas/assistant-diagnostics"
import type { AssistantError } from "@shared/schemas/assistant-error"

type Tool = AssistantDiagnostics["tools"][number]
export { assistantToolLabels as toolLabel } from "@shared/assistant-tool-labels"
export const outcome: Record<Tool["code"], string> = {
    ok: "成功", scope_restricted: "权限受限", invalid_input: "输入无效", output_limit: "输出超限",
    budget_exhausted: "次数超限", unavailable: "不可用", invalid_draft: "方案无效",
}

export const stageLabel: Record<AssistantError["stage"], string> = {
    access: "访问检查", input: "检查请求", configuration: "读取配置", sources: "读取数据源",
    model: "请求模型", tool: "调用工具", validation: "校验方案", delivery: "返回结果", internal: "应用服务",
}
