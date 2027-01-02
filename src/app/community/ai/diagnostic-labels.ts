import type { AssistantDiagnostics } from "@shared/schemas/assistant-diagnostics"
import type { AssistantError } from "@shared/schemas/assistant-error"
import { inspectionOutcome, isSubmissionTool, toolIssueLabels, type AssistantActivity, type ToolResultDetail } from "@shared/schemas/assistant-activity"
import { assistantToolLabels } from "@shared/assistant-tool-labels"

type Tool = AssistantDiagnostics["tools"][number]
export { assistantToolLabels as toolLabel }
export const outcome: Record<Tool["code"], string> = {
    ok: "成功", scope_restricted: "权限受限", invalid_input: "输入无效", output_limit: "输出超限",
    budget_exhausted: "次数超限", unavailable: "不可用", invalid_draft: "草稿未通过校验",
}

export function resultDetail({ inspection, issue, valueLimit, reusedDictionary }: ToolResultDetail) {
    if (issue) return toolIssueLabels[issue]
    if (inspection) return inspectionOutcome(inspection, valueLimit, reusedDictionary)
}

const accepted = new Map(Object.entries({
    propose_workspace: "草稿通过校验", apply_field_dictionary: "字典草稿通过校验", propose_sql: "提案通过校验，未执行语句",
    validate_query: "预检通过，未执行语句", update_task_progress: "已记录进度",
}))

export function toolOutcome(event: ToolResultDetail & { tool: string; code: string }) {
    return resultDetail(event) ?? (event.code === "ok" ? accepted.get(event.tool) ?? outcome.ok
        : Object.hasOwn(outcome, event.code) ? outcome[event.code as Tool["code"]] : "结果未知")
}

export const activityKind = { tool: "工具调用", model: "模型", reuse: "复用已有结果", system: "系统" }
export const activityLabels = new Map(Object.entries({
    ...assistantToolLabels, plan: "规划处理步骤", step: "决定下一步", labels: "整理字段名称", script: "生成显示脚本",
    omitted: "处理记录", repair: "修正方案", split: "重新分项生成", correction: "校验修正", retry: "再次尝试",
    plan_workspace: "规划工作台", plan_transform: "规划显示脚本", repair_proposal: "修正方案", inspect_proposal: "检查当前提案", check_workspace: "核对工作台方案",
    replan: "重新规划", recall_results: "取回本轮资料", organize_context: "整理对话要点", name_fields: "命名字段", write_transform: "编写显示脚本",
    validation: "校验方案", finish_turn: "结束本轮",
}))

const activityResults = new Map(Object.entries({
    repair: "修正中", restored: "首次恢复折叠资料", same_request: "请求相同", same_result: "结果相同", empty_page: "本页为空", validated: "已校验",
    same_failure: "复用上次失败结果，未重新执行", correction: "需要修正", retry: "重试", split: "选择下一步", failed: "未完成", omitted: "部分步骤已省略",
    call: "请求工具", metadata: "请求批量读取", question: "请求补充", finish: "已返回回复",
    invalid: "响应无效", error: "失败", script: "已返回脚本处理结果", reuse: "已复用",
}))

export function activityResult(step: AssistantActivity) {
    if (step.kind === "reuse" && step.tool === "recall_results") return "取回已读资料"
    return activityResults.get(step.code) ?? toolOutcome(step)
}

// A model request is not an invocation. A new invocation returning identical
// data is still an invocation. Only explicit cache receipts count as reuse.
export function activitySummary(activity: readonly AssistantActivity[]) {
    const grouped = new Map<string, { executed: number; reused: number; cachedFailures: number; results: Map<string, number> }>()
    let omitted = false
    for (const step of activity) {
        if (step.code === "omitted") omitted = true
        if (step.kind !== "tool" && step.kind !== "reuse" && !(step.kind === "system" && isSubmissionTool(step.tool))) continue
        const label = activityLabels.get(step.tool) ?? assistantToolLabels.unknown_tool
        const group = grouped.get(label) ?? { executed: 0, reused: 0, cachedFailures: 0, results: new Map<string, number>() }
        if (step.kind === "reuse") {
            if (step.code === "same_failure") group.cachedFailures++
            else group.reused++
        } else {
            group.executed++
            const detail = resultDetail(step)
            if (detail || step.code !== "ok" || accepted.has(step.tool)) {
                const result = toolOutcome(step)
                group.results.set(result, (group.results.get(result) ?? 0) + 1)
            }
        }
        grouped.set(label, group)
    }
    const summary = grouped.size ? [...grouped].map(([label, { executed, reused, cachedFailures, results }]) => {
        const outcomes = [...results].map(([description, count]) => executed > 1 ? `${description} ${count} 次` : description)
        const counts = [executed && `执行 ${executed} 次`, reused && `复用 ${reused} 次`,
            cachedFailures && `复用失败结果 ${cachedFailures} 次`, ...outcomes].filter(Boolean)
        return label + "（" + counts.join("，") + "）"
    }) : [...new Set(activity.filter(step => step.code !== "omitted").map(step => activityKind[step.kind]))]
    const title = omitted ? "处理过程（已省略部分步骤，仅统计所示记录）" : "处理过程"
    return summary.length ? title + " · " + summary.join("、") : title
}

export const stageLabel: Record<AssistantError["stage"], string> = {
    access: "访问检查", input: "检查请求", configuration: "读取配置", sources: "读取数据源",
    model: "请求模型", tool: "调用工具", validation: "校验方案", delivery: "返回结果", internal: "应用服务",
}
