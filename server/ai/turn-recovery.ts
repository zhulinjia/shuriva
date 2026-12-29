import type { AssistantBlock, EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import { toolIssueLabels, toolIssueSchema } from "../../shared/schemas/assistant-activity.js"
import { modelToolSchema, workspaceBindingIssueSchema, type BlockedReason } from "../../shared/schemas/assistant-trace.js"
import { ServiceError } from "../errors.js"
import { aiFailure } from "./failure.js"
import { isDirectoryRead } from "./tools/directory-tools.js"
import type { Turn } from "./turn-state.js"
import { recordProgress } from "./task-delivery.js"
import { scriptReasons } from "./schemas/transform-plan.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"
import type { Feedback } from "./validation-feedback.js"

export const unchangedReason = "提案与当前配置相同，未产生修改，尚不能据此确认用户要求已满足。"
export const editConstraintReason = "提交的操作重复了已有设置，未改变预期的组件或属性。"

export function missingMapping(): Feedback {
    return { tool: "apply_field_dictionary", code: "dictionary_unavailable", path: ["mappings"],
        reason: "已取得值引用，请用 apply_field_dictionary 按 ref 提交映射。不要输出原值。" }
}

type Stall = {
    reason: "repeat_read" | "no_progress"
    tool?: string
    observed?: number
    mutation?: boolean
    miss?: boolean
    evidence?: EvidenceBlock
}

// A failed submission does not commit its goal. The contract still knows
// exactly which of the registered modes this delivery could have used.
export function rejectedModes(issue?: Feedback) {
    if (issue?.tool !== "propose_workspace" || issue.path[0] !== "mode") return
    const allowedModes = issue.constraint?.choices?.filter(mode => proposalSchema.shape.mode.safeParse(mode).success)
    if (!allowedModes?.length) return
    return { section: "mode", goal: allowedModes.includes("create") ? "create" : "edit", allowedModes }
}

// Translate the failed check, never its raw payload, driver exception or rejected identifier.
function rejectedBinding(turn: Turn) {
    const issue = turn.failures.primary
    if (!issue) return
    const { code, path, stage, tool } = issue
    const toolIssue = toolIssueSchema.safeParse(code).data
    if (toolIssue) return toolIssueLabels[toolIssue] + "。"
    if (issue.batch) return "助手同时提交了需要分开处理的操作，这批操作均未执行。"
    if (code === "too_big" && path[0] === "calls")
        return "本批读取超出剩余额度，整批未执行。可减少本批读取或复用已核实的资料。"
    if (code === "too_big" && tool === "recall_results" && path[0] === "refs")
        return "本次选取的资料合计过大，需分次取回。"
    if (path[0] === "targets") {
        const target = typeof path[1] === "number" ? `第 ${path[1] + 1} 个目标` : "目标"
        const detail = path[2] === "role" ? "展示位置" : path[2] === "kind" ? "成果类型" : "设置"
        return `${target}的${detail}未通过检查。可重新生成或选中组件单独调整。`
    }
    const modes = rejectedModes(issue)
    if (modes) {
        const goal = modes.goal === "create" ? "新建工作台" : "修改当前工作台"
        return code === "invalid_type" ? `助手没有正确填写${goal}的提交方式。`
            : `助手选择的提交方式与本轮${goal}的目标不符。`
    }
    if (path[0] === "delivery" && path[1] === "goal" && code === "destination")
        return "助手尝试更换本轮已声明的交付目标，提交未通过检查。"
    if (path[0] === "delivery") return "助手未能正确声明本轮要交付的内容。请重新生成。"
    const position = path.indexOf("operations")
    const index = path[position + 1]
    const operation = position >= 0 && typeof index === "number" ? `第 ${index + 1} 项修改未通过检查。` : ""
    if (code === "missing_proposal") return turn.preflight
        ? preflightMessage(turn.preflight === "mutation") : "助手没有提交通过检查的方案。"
    if (code === "missing_edit") return "助手列出了修改计划，但未交付可应用的修改。"
    if (code === "invalid_reference") return "助手引用了本次没有取得的结果。"
    if (code === "missing_row_identity") return "当前查询没有返回可用的单列主键，无法打开行详情。请核对表格和主键字段权限。"
    if (code === "query_input_alias") return operation + "助手把查询输出名当成了原表字段，筛选绑定未通过校验。"
    if (code === "query_input_unavailable") return operation + "无法核实助手声明的原表筛选字段，请核对查询使用的表和字段。"
    if (code === "control_query") return operation + "无法核实筛选框关联的查询，暂时无法添加筛选。"
    if (code === "control_enum") return "筛选框的初始值不在该字段允许的枚举值中。"
    if (code === "control_uuid") return "筛选框的初始值需要完整的 UUID。"
    if (code === "unknown_target") return "找不到要修改的组件。请重新选中目标组件。"
    if (code === "duplicate_change" || code === "view_conflict") return "编辑计划里有相互冲突的设置，无法一次应用。"
    if (code === "review_incomplete") return "实际展示与本轮要求未能核对一致，本次修改未交付。"
    if (code === "unchanged") return unchangedReason
    if (code === "edit_constraint" && path[0] === "editPlan") return editConstraintReason
    if (code === "destination" || code === "sql_destination" || path.at(-1) === "destination") return "助手选择的交付方式与当前任务不符，未应用修改或执行查询。"
    if (code === "scope_restricted") return "生成的方案引用了授权范围以外的表、字段或关联。请核对所选范围。"
    if (tool === "plan_workspace") {
        const action = path[0] === "actions" && typeof path[1] === "number" ? `计划中的第 ${path[1] + 1} 项操作` : "助手拟定的编辑计划"
        if (code === "invalid_type") return action + "缺少必填设置或使用了错误的参数类型。"
        if (code === "unrecognized_keys") return action + "包含未声明的属性。"
        return action + "无法应用到当前组件或设置。"
    }
    if (code === "workspace_invalid_params") return "查询条件和参数没有一一对应，查询未执行。"
    if (code === "workspace_field_unavailable" || code === "unavailable_dependency" || code === "unknown_query")
        return "无法核实查询引用的表、字段或关联，查询未执行。"
    if (stage === "prepare") return "数据库预检未通过，查询未执行。"
    if (stage === "analysis" || code === "sql_contract" || tool === "propose_sql" || tool === "validate_query")
        return "生成的查询语句或参数不符合当前数据源的要求，未执行。"
    if (code === "control_field" || code === "control_type" || code === "control_operator") {
        const pos = path.findIndex(part => part === "controls" || part === "pageFilters")
        const item = path[pos + 1]
        const label = pos >= 0 && typeof item === "number" ? `第 ${item + 1} 个筛选框` : "筛选框"
        if (code === "control_operator") return label + (issue.constraint?.control?.operator
            ? "的匹配方式不适用于该字段。" : "缺少匹配方式。")
        if (code === "control_type") return label + "所选字段的类型不支持筛选。"
        return label + "未匹配到查询中的可筛选字段。"
    }
    if (code === "invalid_filter") return "筛选条件和查询字段不匹配，无法应用本次筛选设置。"
    if (workspaceBindingIssueSchema.safeParse(code).success && stage === "binding") return operation + issue.reason
    if (stage === "binding" || code === "invalid_binding") return "组件需要的字段与查询能提供的结果不匹配。"
    if (path.includes("title") && (code === "too_small" || code === "too_big"))
        return operation + (code === "too_small" ? "助手生成的标题字符数不足。" : "助手生成的标题字符数超过上限。")
    // Only structural replay produces this static public diagnosis. Never use a
    // schema's raw exception or any SQL error as user-facing copy.
    if (position >= 0 && code === "invalid_document" && stage === "contract") return operation + issue.reason
    if (operation) return operation + "操作类型、修改目标或设置不符合当前组件的要求。"
    if (tool === "describe_dataset" || tool && isDirectoryRead(tool))
        return "助手没有正确指定要查看的表或字段，无法核实查询所需的信息。"
    if (path.includes("layout")) return "生成的组件位置或尺寸不符合工作台布局要求。"
    if (path.includes("version")) return "生成的工作台格式与当前版本不符。"
    if (tool === "propose_workspace" || tool === "query_dataset") return "助手生成的工作台缺少有效的组件或查询设置。"
    return "助手未能生成当前可用的操作。"
}

function preflightMessage(mutation?: boolean) {
    return mutation ? "写入语句通过了预检，尚未交付待确认的写入提案。数据未更改。"
        : "查询通过了预检，尚未交付可运行的查询。查询未执行，尚无查询结果。"
}

function stalled(stall: Stall) {
    if (stall.tool === "validate_query") return preflightMessage(stall.mutation)
    if (stall.miss) return "在当前可见范围内没有搜到匹配的表。可核对表名和所选数据源。"
    if (stall.reason === "no_progress") return "继续翻页没有找到更多可用信息，已停止重复读取。"
    if (stall.tool === "describe_workspace") return "助手重复查看了相同的工作台设置，未交付修改。"
    if (stall.tool === "list_workspace_capabilities") return "助手重复核对了相同的功能说明，未交付可执行的方案。"
    if (stall.tool === "list_api_actions") return "助手重复查看了相同的接口目录，未交付查询。"
    if (stall.tool === "get_workspace_changes" || stall.tool === "get_previous_attempts" ||
        stall.tool === "search_conversation" || stall.tool === "read_conversation") return "助手重复查看了已有记录，未能据此完成本次请求。"
    if (stall.tool === "read_task_progress") return "助手重复查看了已有的任务进度，未能据此完成本次请求。"
    if (stall.tool === "read_workspace_rules") return "助手重复查看了已有的工作台规则，未能据此完成本次请求。"
    if (stall.tool && isDirectoryRead(stall.tool)) return "助手重复查阅了相同的表目录，未能据此完成本次请求。"
    if (stall.tool !== "describe_dataset") return "助手重复查阅了已有资料，未能据此完成本次请求。"
    const checked = stall.observed ? `已查看 ${stall.observed} 张表的字段。` : "已查看表结构。"
    return checked + "助手重复读取了相同的字段信息，没有生成可运行的查询，因此还没有查询结果。"
}

function limitReason(turn: Turn) {
    const { limits, stopped } = turn.budget
    switch (stopped) {
        case "repairs": return limits.repairs ? "本轮自动修正次数已用完。" : "当前未启用自动修正。"
        case "inputTokens": return "本轮可发送给模型的内容已达上限。"
        case "outputTokens": return "本轮模型可返回的内容已达上限。"
        case "requests": return `已达到本轮模型请求上限（${limits.modelRequests} 次）。`
        case "tools": return `已达到本轮工具调用上限（${limits.toolCalls} 次）。`
        case "bytes": return `本轮发送的资料将超过 ${limits.requestKiB} KiB。`
        case "context": return `本次需要处理的资料超过 ${limits.promptKiB} KiB。`
        case "input": return "助手提交的单次操作过大。"
        case "output": return "读取的资料超过本轮可处理的大小。"
    }
}

const interruptions = {
    ai_tool_budget_exhausted: "本轮处理已达上限。",
    ai_context_too_large: "本次所需的资料超出可处理的范围。",
    ai_response_too_large: "模型返回的内容过大。",
    ai_invalid_table_columns: "表格列与查询输出字段不匹配。",
    ai_query_fields_unavailable: "助手选用了重复或尚未核实的查询字段。",
    ai_invalid_query_plan: "生成的查询缺少可用的字段或条件。",
    ai_no_progress: "助手重复尝试后仍未生成可用的方案。",
    ai_invalid_tool_call: "助手提交的操作或参数与当前可用功能不匹配。",
    ai_invalid_reference: "助手引用了本轮没有取得的结果。",
    ai_invalid_response: "模型没有返回可用的操作或答复。",
    ai_invalid_workspace: "生成的工作台缺少有效的组件或查询设置。",
}

function recoverable(error: ServiceError): error is ServiceError & { reason: keyof typeof interruptions } {
    return !!error.reason && Object.hasOwn(interruptions, error.reason)
}

export function invalidDecision(error: unknown) {
    return error instanceof ServiceError && (error.reason === "ai_invalid_tool_call" ||
        error.reason === "ai_invalid_response" || error.reason === "ai_invalid_reference")
}

export async function checkDelivery(turn: Turn) {
    turn.check()
    await turn.scope.assertStructureCurrent(turn.signal)
    turn.check()
}

// Only a checked deliverable can survive a subsequent model failure.
export function optionalSummaryFailed(error: unknown, turn?: Turn) {
    if (!(error instanceof ServiceError)) return false
    if (recoverable(error)) return true
    const { reason } = error
    if (reason !== "ai_connection_failed" && reason !== "ai_provider_unavailable" && reason !== "ai_daily_budget_exhausted" &&
        reason !== "ai_timeout" && reason !== "ai_rate_limited" && reason !== "ai_request_rejected") return false
    // Use only local, allowlisted copy. Do not issue another optional request
    // to the interrupted provider, regardless of the delivery policy.
    if (turn) turn.modelInterruption = aiFailure(reason).message
    return true
}

export async function recoverCheckpoint(turn: Turn, question?: string): Promise<AssistantBlock[]> {
    const staged = turn.checkpoint!
    turn.options.onStage?.("delivery")
    await checkDelivery(turn)
    recordProgress(turn, staged.report, "checkpoint")
    turn.options.record?.({ kind: "decision", reason: "draft_only" })
    if (question) return [staged.draft, { kind: "question", text: question, options: [] }]
    return [staged.draft, { kind: "text", refs: [], text: "后续步骤未完成，已保留本轮最近一次通过校验的草稿。可以继续补充需求。" }]
}

// Stale evidence, authorization, cancellation and storage failures must propagate.
export async function recoverTurn(turn: Turn, error: unknown, privateTask = turn.privateTask, stall?: Stall): Promise<AssistantBlock[]> {
    if (turn.checkpoint && optionalSummaryFailed(error, turn)) return recoverCheckpoint(turn)
    if (!(error instanceof ServiceError) || !recoverable(error)) throw error
    turn.options.onStage?.("delivery")
    await checkDelivery(turn)
    // The last authorized lookup may have spent the final request. A
    // successful lookup is not evidence that the mapping was applied.
    if (turn.inspections?.active && !turn.failures.primary) turn.failures.rejectPlan([missingMapping()])
    const issue = turn.failures.primary
    const limited = error.reason === "ai_tool_budget_exhausted" || error.reason === "ai_context_too_large" || error.reason === "ai_response_too_large"
    const reason: BlockedReason = stall?.reason ?? (issue?.code === "missing_edit" ? "missing_edit" : issue?.code === "missing_proposal" ? "missing_step"
        : error.reason === "ai_invalid_tool_call" ? "invalid_step"
        : error.reason === "ai_invalid_reference" ? "invalid_reference"
        : error.reason === "ai_invalid_response" ? "missing_step"
        : error.reason === "ai_no_progress" ? "no_progress" : limited ? "turn_limit" : "validation")
    const tool = issue?.tool
    if (!stall) turn.options.record?.({ kind: "decision", reason, tool: modelToolSchema.safeParse(tool).data,
        stage: issue?.stage, issue: issue?.code, ...(issue?.batch && { batch: issue.batch }) })
    const scriptBlock = issue?.constraint?.transformBlocked
    const privateText = privateTask === "labels" || tool === "name_fields" ? "字段名称或引用未通过校验，原工作台已保留。"
        : scriptBlock ? scriptReasons[scriptBlock] + "未生成可试运行的脚本，工作台未修改。"
        : tool === "write_transform" ? "脚本生成结果未通过格式校验，未生成可试运行的提案。"
        : privateTask === "script" || tool === "plan_transform" ? "未能生成可试运行的脚本，工作台未修改。"
        : undefined
    const limit = limited ? limitReason(turn) ?? interruptions[error.reason] : ""
    if (privateText) return [{ kind: "question", blocked: reason, text: limit + privateText, options: [], privateContext: true }]
    const outcome = turn.context.surface === "edit" ? "原工作台已保留。" : "尚未生成预览。"
    // A later lookup stall does not erase the more specific failed check.
    const problem = rejectedBinding(turn) ?? (turn.preflight ? preflightMessage(turn.preflight === "mutation")
        : stall ? stalled(stall) : !limited ? interruptions[error.reason] : "")
    const action = !turn.privateContext && (issue?.code === "control_uuid" || issue?.code === "control_enum")
        ? "可改用有效值，或取消预填初始值。" : ""
    const text = problem + limit + outcome + action
    const notice: AssistantBlock = { kind: "question", text, options: [], blocked: reason }
    return !turn.privateContext && stall?.evidence?.rows.length ? [stall.evidence, notice] : [notice]
}
