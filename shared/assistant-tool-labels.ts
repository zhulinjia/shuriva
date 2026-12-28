// Shared public identifiers only. The server separately controls which tools
// a turn can see and which operations may execute.
export const directoryToolLabels = { list_datasets: "查看数据目录" }

export const assistantToolLabels = {
    ...directoryToolLabels, describe_dataset: "读取表结构", list_workspace_capabilities: "查看组件能力", list_api_actions: "查看 API 操作",
    inspect_field: "核对字段取值", apply_field_dictionary: "设置列字典", describe_workspace: "读取工作台",
    propose_workspace: "生成工作台", update_task_progress: "整理需求进度", query_dataset: "准备查询",
    propose_sql: "生成查询方案", validate_query: "校验查询", search_conversation: "搜索对话", read_conversation: "读取对话",
    get_previous_attempts: "查看之前的尝试", get_workspace_changes: "查看工作台变更", read_task_progress: "查看需求进度",
    read_workspace_rules: "读取业务规则", suggest_workspace_rule: "建议业务规则", unknown_tool: "未识别的工具",
}
