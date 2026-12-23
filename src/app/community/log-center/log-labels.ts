import type { AssistantTrace, TraceEvent, TraceSummary } from "@shared/schemas/assistant-trace"
import { outcome, stageLabel, toolLabel } from "../ai/diagnostic-labels"

const timestamp = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    fractionalSecondDigits: 3, hourCycle: "h23",
})

export function localTime(ms: number) {
    return timestamp.format(ms).replace(",", ".")
}

export function surfaceLabel(item: TraceSummary) {
    return item.surface === "edit" ? "修改工作台" : "创建工作台"
}

export const resultLabel = {
    answer: "已回答", draft: "已生成", proposal: "已提案", question: "需要澄清", blocked: "任务未完成", failed: "失败", cancelled: "已取消",
}
export const providers = { deepseek: "DeepSeek", openai: "OpenAI", anthropic: "Anthropic", custom: "自定义" }
export function modelLabel(row: Pick<TraceSummary, "provider" | "model">) {
    return providers[row.provider] + " · " + row.model.slice(0, 8)
}
const failureLabel = {
    configuration: "模型配置有误", authentication: "身份验证未通过", authorization: "没有访问权限", invalid: "输入无效",
    unavailable: "服务不可用", conflict: "状态冲突", timeout: "请求超时", budget: "调用或上下文超限",
    provider: "模型服务异常", response: "响应格式异常", reference: "引用无效", validation: "方案未通过校验",
    no_progress: "重复操作未推进", internal: "内部异常",
}
const decisions = {
    model_question: "模型发起澄清", missing_step: "未收到有效步骤", missing_edit: "未得到可用的编辑方案",
    destination: "需要确认操作目标", empty_search: "多次检索无结果，需要选择数据表", repeat_read: "重复读取了相同信息",
    reuse: "复用之前的读取结果", repair: "尝试修复方案", correction: "补充查询依据", retry: "重新请求模型",
    invalid_step: "工具选择或参数无效", invalid_reference: "结果引用无效",
    turn_limit: "本轮处理达到上限", draft_only: "已交付校验通过的草稿，省略补充说明",
    validation: "校验未通过", target: "超出当前编辑目标", other_question: "需要澄清，具体原因未记录",
    duplicate_question: "重复询问了同一问题", no_progress: "连续操作未能推进任务",
}
const actions = {
    call: "选择工具", metadata: "批量读取结构", question: "请求澄清", finish: "提交结果",
    invalid: "无效响应", error: "调用未完成", script: "生成脚本",
}
const purposes = { step: "模型", plan: "编辑规划", labels: "字段命名", script: "脚本提案" }
const selectedTool = { ...toolLabel, plan_workspace: "规划修改", plan_transform: "规划脚本", name_fields: "命名字段", write_transform: "编写脚本", repair_workspace: "修正方案属性", replan: "重新规划" }
const issues = {
    invalid_document: "工作台结构不符合要求", invalid_filter: "筛选条件无效", invalid_binding: "数据绑定无效",
    unconfirmed_query_value: "查询值待确认",
}
const rules = {
    invalid_type: "缺少属性或类型不符", invalid_value: "取值不在允许范围", invalid_union: "结构不匹配",
    invalid_format: "格式有误", too_small: "未达到下限", too_big: "超出上限",
    unrecognized_keys: "存在未定义属性", custom: "组合约束未满足",
}

export function resultReason(report: AssistantTrace) {
    if (report.failure) {
        const reason = failureLabel[report.failure]
        if (report.failure === "validation" && report.stage === "validation") {
            const last = report.events.at(-1)?.event
            return last?.kind === "rejection" && !report.incomplete ? reason + " · " + issues[last.code] : reason
        }
        return stageLabel[report.stage] + " · " + reason
    }
    if (report.outcome === "question" || report.outcome === "blocked") {
        const last = report.events.findLast(({ event }) => event.kind === "decision" &&
            !["repair", "correction", "retry", "reuse"].includes(event.reason))?.event
        if (last?.kind === "decision") return decisions[last.reason]
    }
    if (report.outcome === "cancelled") return "取消时所在步骤 · " + stageLabel[report.stage]
    if (report.outcome === "failed") return "未完成的步骤 · " + stageLabel[report.stage]
}

export function describeEvent(e: TraceEvent): [string, string?] {
    switch (e.kind) {
        case "stage": return [stageLabel[e.stage]]
        case "decision": return [decisions[e.reason]]
        case "rejection": return [issues[e.code], [e.path?.join("."), e.rule && rules[e.rule], `共 ${e.issues} 项校验问题`].filter(Boolean).join(" · ")]
        case "context": return ["可用范围与对话上下文", [
            `${e.sources} 个来源`, `${e.tables} 张表或接口`, `${e.components} 个组件`, `${e.recent} 轮近期修改`,
            e.goal && "原始目标", e.previous && "上轮指令", e.clarification && "澄清上下文", e.selected && "指定表",
        ].filter(Boolean).join(" · ")]
        case "model": return [`${e.purpose === "step" ? "" : purposes[e.purpose] + " · "}${e.bytes ? actions[e.action] : "未发送"}${e.tool ? " · " + selectedTool[e.tool] : ""}`,
            `${e.elapsedMs} ms · ${e.observations} 项工具结果 · 输入 ${e.inputTokens ?? "未知"} / 输出 ${e.outputTokens ?? "未知"} Token · ${e.bytes} B`]
        case "tool": return [`${toolLabel[e.tool]} · ${outcome[e.code]}`, [
            e.elapsedMs + " ms", e.dataset && "数据集 #" + e.dataset, e.search && "关键词检索",
            e.matches !== undefined && `本页 ${e.matches} 项`, e.suggestions && `${e.suggestions} 个候选`,
            e.columns !== undefined && e.columns + " 个字段", e.relations !== undefined && e.relations + " 条关系",
            e.rules !== undefined && (e.tool === "describe_dataset" ? "共 " : "本页 ") + e.rules + " 条规则", e.more && "还有下一页",
        ].filter(Boolean).join(" · ")]
    }
}
