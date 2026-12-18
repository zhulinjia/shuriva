import type { LogCode, LogEntry, LogEvent } from "@shared/schemas/log-center"

export const kindLabels = { ai: "AI", query: "查询", operation: "操作", runtime: "运行" } satisfies Record<LogEntry["kind"], string>

export const eventLabels: Record<LogCode, string> = {
    rows: "读取组件数据", total: "读取总数", version: "查询历史版本", preview: "查询预览",
    api_read: "接口查询", api_records: "读取接口操作候选记录",
    save: "保存工作台", create: "创建工作台", duplicate: "复制工作台", remove: "删除工作台",
    restore: "恢复工作台版本", undo: "撤销", redo: "重做", manage: "管理工作台", export: "导出表格",
    authorize: "调整数据库写入授权", db_prepare: "数据库写入预检", db_execute: "执行数据库写入",
    db_cancel: "取消数据库写入", db_review: "核对新增记录", db_reconcile: "登记核对结果",
    api_prepare: "接口操作预检", api_confirm: "确认接口操作", api_cancel: "取消接口操作", api_resolve: "核对接口操作",
    note_prepare: "备注预检", note_execute: "提交备注", note_cancel: "取消备注",
    refund_prepare: "退款申请预检", refund_execute: "提交退款申请", export_prepare: "导出预检", export_execute: "生成导出文件",
    auto_refresh_failure: "组件自动刷新", render_failure: "组件渲染", script_failure: "执行显示脚本", script_trial_failure: "显示脚本试运行",
}

export const eventResults: Record<LogEvent["outcome"], string> = {
    succeeded: "成功", failed: "失败", cancelled: "已取消", expired: "已过期", pending: "待确认或处理中",
    unknown: "结果未知", accepted: "已受理", rejected: "已拒绝", reviewed_present: "已核对写入", reviewed_absent: "已核对未写入",
}

const reasons: Record<NonNullable<LogEvent["reason"]>, string> = {
    invalid_input: "参数无效", unauthorized: "登录已失效", forbidden: "权限受限", not_found: "资源不存在",
    conflict: "状态冲突", rate_limited: "请求过于频繁", unavailable: "服务不可用", upstream_failure: "上游服务异常", internal: "内部异常",
}

export function eventSummary(report: LogEvent) {
    return [eventLabels[report.code], eventResults[report.outcome], report.reason && reasons[report.reason]].filter(Boolean).join(" · ")
}
