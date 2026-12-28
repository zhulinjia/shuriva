import type { AssistantTrace, ReviewIssue, TokenUsage, TraceEvent, TraceProposalIssue, TraceSummary } from "@shared/schemas/assistant-trace"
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
    partial: "范围不完整", answer: "已回答", draft: "已生成", proposal: "已提案", question: "需要澄清", blocked: "任务未完成", failed: "失败", cancelled: "已取消",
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
    reuse: "复用之前的读取结果", repair: "尝试修复方案", split: "重新分项生成工作台", correction: "补充查询依据", retry: "重新请求模型",
    invalid_step: "工具选择或参数无效", invalid_reference: "结果引用无效",
    unchanged: "候选与当前配置相同", turn_limit: "本轮处理达到上限", draft_only: "已交付校验通过的草稿，省略补充说明",
    validation: "校验未通过", target: "超出当前编辑目标", other_question: "需要澄清，具体原因未记录",
    no_progress: "连续操作未能推进任务", review: "需求清单核对结果",
}
export const reviewPhaseLabel = { initial: "首次复核", local: "局部复核" }
const reviewIssues: Partial<Record<string, string>> = {
    review_schema_invalid: "清单格式无效", review_count_mismatch: "清单项数不符", review_item_missing: "缺少需求项",
    review_item_duplicate: "需求项重复", review_ref_unknown: "证据引用无效", review_kind_mismatch: "证据类型不符",
    review_target_mismatch: "证据目标不符", review_field_mismatch: "证据字段不符", review_role_mismatch: "字段角色不符",
    review_scope_mismatch: "证据范围不符", review_incomplete: "清单信息不完整", review_stale: "复核版本已失效",
    review_operator_mismatch: "筛选操作符不符", review_intent_mismatch: "证据与本轮意图不符", review_ambiguous: "证据指向不明确",
} satisfies Record<ReviewIssue, string>
const evidenceKind = {
    component: "组件", control: "控件", column: "展示列", dictionary: "字典", color: "颜色", query: "查询",
    rowEdit: "行编辑", toolbarEdit: "工具栏编辑", toolbarInsert: "工具栏新增", toolbarDelete: "工具栏删除",
    insertButton: "新增按钮", insertForm: "新增表单", cards: "记录卡片", list: "记录清单", recordSections: "记录分组",
    copy: "复制组件", borrow: "借用布局", chart: "图表", metric: "指标", count: "计数",
}
const actions = {
    call: "选择工具", metadata: "批量读取结构", question: "请求澄清", finish: "提交结果",
    invalid: "无效响应", error: "调用未完成", script: "生成脚本",
}
const purposes = { step: "模型", plan: "编辑决策", labels: "字段命名", script: "脚本提案" }
const selectedTool = { ...toolLabel, plan_workspace: "规划修改", plan_transform: "规划脚本", name_fields: "命名字段", write_transform: "编写脚本", repair_proposal: "修正提案", replan: "重新规划", review_delivery: "复核交付", recall_results: "取回本轮资料", finish_turn: "结束本轮" }
const issues = {
    invalid_document: "工作台结构不符合要求", invalid_filter: "筛选条件无效", invalid_binding: "数据绑定无效",
    unconfirmed_query_value: "控件条件待确认",
}
const rules = {
    invalid_type: "缺少属性或类型不符", invalid_value: "取值不在允许范围", invalid_union: "结构不匹配",
    invalid_format: "格式有误", too_small: "未达到下限", too_big: "超出上限",
    unrecognized_keys: "存在未定义属性", custom: "组合约束未满足",
}

function parameterIssue(issue: TraceProposalIssue) {
    return [issue.component, issue.path.join("."), rules[issue.rule], issue.unknownCount && `${issue.unknownCount} 个`,
        issue.inline !== undefined && (issue.inline ? "已提供属性定义" : "仅有概要"),
        issue.detailRead !== undefined && (issue.detailRead ? "已查阅详细定义" : "未查阅详细定义"),
    ].filter(Boolean).join(" ")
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
    if (report.outcome === "partial" || report.followUp) return [
        report.delivery && resultLabel[report.delivery], report.notices && `${report.notices} 项范围提示`, report.followUp && "还有后续问题",
    ].filter(Boolean).join(" · ")
    if (report.outcome === "question" || report.outcome === "blocked") {
        const last = report.events.findLast(({ event }) => event.kind === "decision" &&
            !["repair", "correction", "retry", "reuse", "review"].includes(event.reason))?.event
        if (last?.kind === "decision") return decisions[last.reason]
    }
    if (report.outcome === "cancelled") return "取消时所在步骤 · " + stageLabel[report.stage]
    if (report.outcome === "failed") return "未完成的步骤 · " + stageLabel[report.stage]
}

export function tokenDetails(usage: TokenUsage) {
    const { cacheReadTokens, noCacheTokens, cacheWriteTokens, reasoningTokens } = usage
    return [
        cacheReadTokens !== undefined && `缓存命中 ${cacheReadTokens}`,
        noCacheTokens !== undefined && `未命中 ${noCacheTokens}`,
        cacheWriteTokens !== undefined && `缓存写入 ${cacheWriteTokens}`,
        reasoningTokens !== undefined && `推理 ${reasoningTokens}`,
    ].filter(Boolean).join(" · ")
}

export function describeEvent(e: TraceEvent): [string, string?] {
    switch (e.kind) {
        case "dialogue": return ["对话恢复", ({
            restored: "已恢复", restarted: "服务重启或切换后恢复", session_changed: "登录会话不同",
            context_changed: "对话或工作台不匹配", snapshot_missing: "快照不可用", invalid: "引用无效",
        })[e.status]]
        case "stage": return [stageLabel[e.stage]]
        case "timing": return [{ sources: "准备数据源与授权范围", recheck: "复查结构与授权范围", preflight: "数据库读取预检" }[e.phase],
            [e.ok ? "完成" : "未通过", e.elapsedMs + " ms"].join(" · ")]
        case "decision": return [decisions[e.reason], [
            e.reason !== "review" && e.tool && selectedTool[e.tool], e.ref && "结果 " + e.ref, e.batchSize && `本批 ${e.batchSize} 项`,
            e.detail && ({ same_request: "同一请求", same_result: "相同结果", empty_page: "空页",
                validated: "仅完成预检", same_failure: "相同错误" })[e.detail],
            e.stage && ({ contract: "参数校验", analysis: "查询分析", prepare: "数据库预检", binding: "数据绑定" })[e.stage],
            e.itemIndex !== undefined && `第 ${e.itemIndex + 1} 项`,
            e.targetIndex !== undefined && `目标 ${e.targetIndex + 1}`, e.targetProperty,
            e.batch && `第 ${e.batch.firstInvalid + 1} 项违反${e.batch.mode === "single" ? "单步调用" : "并行读取"}限制，整批 ${e.batch.count} 项均未执行`,
            e.batch && e.batch.tools.map(tool => selectedTool[tool]).join("、") + (e.batch.count > e.batch.tools.length ? "…" : ""),
            e.issue && !e.batch && (reviewIssues[e.issue] ?? e.issue),
            e.expectedKind && "预期为" + evidenceKind[e.expectedKind], e.actualKind && "实际为" + evidenceKind[e.actualKind],
            e.completed !== undefined && `已完成 ${e.completed} 项`, e.pending !== undefined && `待办 ${e.pending} 项`,
        ].filter(Boolean).join(" · ")]
        case "rejection": return [issues[e.code], [e.path?.join("."), e.rule && rules[e.rule],
            e.binding && ({
                query_input_alias: "输出别名误填为原表字段", query_input_unavailable: "原表字段未核实",
                control_field: "筛选字段不匹配", control_type: "字段类型不支持筛选", control_operator: "筛选方式不适用",
                control_query: "无法解析筛选所需的查询", control_enum: "枚举初始值无效", control_uuid: "UUID 初始值无效",
            })[e.binding],
            e.queryResolved === true && "已解析查询", e.filterableCount !== undefined && `可筛选 ${e.filterableCount} 个字段`,
            `共 ${e.issues} 项校验问题`].filter(Boolean).join(" · ")]
        case "context": return ["可用范围与对话上下文", [
            `${e.sources} 个来源`, `${e.tables} 张表或接口`, `${e.components} 个组件`, `${e.recent} 轮近期修改`,
            e.goal && "原始目标", e.previous && "上轮指令", e.clarification && "澄清上下文", e.selected && "指定表",
        ].filter(Boolean).join(" · ")]
        case "model": return [`${e.purpose === "step" ? "" : purposes[e.purpose] + " · "}${e.bytes ? actions[e.action] : "未发送"}${e.tool ? " · " + selectedTool[e.tool] : ""}`,
            [e.review && `${reviewPhaseLabel[e.review.phase]} ${e.review.items} 项 · 版本 ${e.review.revision}`,
                e.correction && ({ local: "局部修复", resubmit: "完整重提", other: "修复期间" })[e.correction],
                `${e.elapsedMs} ms · ${e.observations} 项工具结果 · 输入 ${e.inputTokens ?? "未知"} / 输出 ${e.outputTokens ?? "未知"} Token`,
                tokenDetails(e), `请求 ${e.bytes} B`, e.toolBytes !== undefined && `工具定义 ${e.toolBytes} B`,
                e.systemBytes !== undefined && `系统提示 ${e.systemBytes} B`, e.contextBytes !== undefined && `上下文 ${e.contextBytes} B`,
            ].filter(Boolean).join(" · ")]
        case "tool": return [`${toolLabel[e.tool]} · ${outcome[e.code]}`, [
            e.elapsedMs + " ms", e.dataset && "数据集 #" + e.dataset, e.search && "关键词检索",
            e.matches !== undefined && `本页 ${e.matches} 项`, e.suggestions && `${e.suggestions} 个候选`,
            e.inspection && ({ success: "取值完成", empty: "没有非空值", too_many_values: "不同值过多", access_denied: "字段未授权",
                unsupported: "不支持该字段", timeout: "取值超时", scope_changed: "范围已变化", unavailable: "取值失败" })[e.inspection],
            e.valueCount !== undefined && e.valueCount + " 个取值",
            e.columns !== undefined && e.columns + " 个字段", e.relations !== undefined && e.relations + " 条关系",
            e.more && "还有下一页", e.parameterIssues?.map(parameterIssue).join(" · "),
            e.parameterIssues && e.proposalVersion && "参数版本 " + e.proposalVersion,
        ].filter(Boolean).join(" · ")]
    }
}
