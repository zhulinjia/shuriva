import { z } from "zod"
import { dictionaryLimits } from "../dictionary-limits.js"
import { tableTones } from "./workspace-blocks/table-format.js"

// The same bounded facts are safe in live diagnostics, history and persisted traces.
export const toolIssueLabels = {
    inspection_target: "本轮字段引用无效",
    inspection_limit: "本轮可核对的字段数已达上限",
    inspection_mode: "该字段未开放扩展取值",
    inspection_classification: "缺少字段敏感性和分类判断",
    dictionary_ambiguous: "无法唯一确定要纠正的字典项",
    dictionary_conflict: "字典取值类型冲突或容量不足",
    dictionary_disabled: "该字段已停用字典",
    dictionary_mappings: "映射不完整或有重复",
    dictionary_reference: "映射引用不属于当前字段",
    dictionary_target: "当前组件无法应用字典",
    dictionary_unavailable: "取值后的映射未完成",
    invalid_page: "历史片段位置或容量无效",
    invalid_rule: "长期规则的引用或适用范围无效",
}
export const toolIssueSchema = z.enum(Object.keys(toolIssueLabels) as (keyof typeof toolIssueLabels)[])
export const inspectionLabels = {
    success: "字段核对完成", empty: "没有非空值", too_many_values: "不同取值过多，未返回取值",
    value_budget_exhausted: `继续发送完整取值会超过本轮 ${dictionaryLimits.turnValues} 项限额`,
    field_budget_exhausted: toolIssueLabels.inspection_limit,
    mapping_budget: "已核对取值，剩余调用额度不足以生成映射并完成交付",
    mapping_invalid: "已核对取值，模型生成的映射未通过校验",
    mapping_too_large: "已核对取值，模型生成的映射超过响应上限",
    mapping_timeout: "已核对取值，模型生成映射时超时",
    mapping_unavailable: "已核对取值，映射模型请求失败",
    previously_inspected: "本轮已核对同一来源字段，请复用已验证结果或改选方案",
    palette_limit: `可用字典颜色仅 ${tableTones.length} 种，不能为每个值分配不同颜色`,
    dictionary_full: `字典合计超过 ${dictionaryLimits.capacity} 项，已移除项仍占容量`,
    no_new_mappings: "没有需要新增的映射", dictionary_conflict: toolIssueLabels.dictionary_conflict,
    access_denied: "未授权读取字段值", unsupported: "不支持自动映射该字段",
    timeout: "取值超时", scope_changed: "授权或结构已变化", unavailable: "核对未完成",
}
export const inspectionStatusSchema = z.enum(Object.keys(inspectionLabels) as (keyof typeof inspectionLabels)[])

export function inspectionOutcome(status: keyof typeof inspectionLabels, valueLimit?: number, reusedDictionary = false) {
    const reason = status === "too_many_values" && valueLimit !== undefined
        ? `不同取值超过 ${valueLimit} 项，未返回取值` : inspectionLabels[status]
    return reusedDictionary ? reason + "，仅复用已有字典，覆盖范围未核实" : reason
}

export const toolResultDetailSchema = z.strictObject({
    inspection: inspectionStatusSchema.optional(),
    valueLimit: z.int().positive().optional(),
    reusedDictionary: z.literal(true).optional(),
    issue: toolIssueSchema.optional(),
})
export type ToolResultDetail = z.infer<typeof toolResultDetailSchema>

export const activitySchema = z.strictObject({
    ...toolResultDetailSchema.shape,
    kind: z.enum(["tool", "model", "reuse", "system"]),
    tool: z.string().min(1).max(64),
    code: z.string().min(1).max(48),
    elapsedMs: z.int().nonnegative().optional(),
})
export const assistantActivitySchema = z.array(activitySchema).max(96)
export type AssistantActivity = z.infer<typeof activitySchema>

// A proposal or preflight can reach the checker without ever being delivered.
// Planning, evidence lookups and completion messages are separate events.
const submissionTools = new Set(["propose_workspace", "apply_field_dictionary", "query_dataset", "propose_sql", "validate_query"])
export function isSubmissionTool(tool: string) {
    return submissionTools.has(tool)
}
