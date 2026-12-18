import type { AssistantDiagnostics } from "@shared/schemas/assistant-diagnostics"
import type { AssistantError } from "@shared/schemas/assistant-error"

type Tool = AssistantDiagnostics["tools"][number]
export const toolLabel: Record<Tool["tool"], string> = {
    list_datasets: "查看数据目录", describe_dataset: "读取表结构", list_workspace_capabilities: "查看组件能力",
    list_api_actions: "查看 API 操作", get_business_rules: "读取业务规则", propose_business_rule: "建议业务规则",
    describe_workspace: "读取工作台", propose_workspace: "生成工作台", query_dataset: "准备查询",
    propose_sql: "生成查询方案", validate_query: "校验查询", unknown_tool: "未识别的工具",
}
export const outcome: Record<Tool["code"], string> = {
    ok: "成功", scope_restricted: "权限受限", invalid_input: "输入无效", output_limit: "输出超限",
    budget_exhausted: "次数超限", unavailable: "不可用", invalid_draft: "方案无效",
}

export const stageLabel: Record<AssistantError["stage"], string> = {
    access: "访问检查", input: "检查请求", configuration: "读取配置", sources: "读取数据源",
    model: "请求模型", tool: "调用工具", validation: "校验方案", delivery: "返回结果", internal: "应用服务",
}
