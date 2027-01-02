import type { z } from "zod"
import { pageFilterIssueSchema } from "../../shared/schemas/workspace-blocks/validate-page-bindings.js"
import { bindingKindSchema, layoutConstraintSchema, type LayoutConstraint } from "../../shared/schemas/workspace.js"
import type { BindingFeedback } from "./binding-feedback.js"
import { draftRuleSchema, type RejectedBatch } from "../../shared/schemas/assistant-trace.js"
import { aiFailure } from "./failure.js"
import { diagnosticFields, objectFields } from "./schemas/diagnostic-fields.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import type { TransformBlock } from "./schemas/transform-plan.js"

export type Feedback = {
    code: string
    path: (string | number)[]
    reason: string
    stage?: "contract" | "analysis" | "prepare" | "binding"
    tool?: string
    cached?: true
    callIndex?: number
    batch?: RejectedBatch
    unknownCount?: number
    allowedProperties?: string[]
    constraint?: {
        layout?: LayoutConstraint
        pageFilter?: z.infer<typeof pageFilterIssueSchema> & {
            relatedPath?: (string | number)[]
            properties?: ("label" | "operator" | "valueType" | "defaultValue")[]
        }
        binding?: BindingFeedback
        transformBlocked?: TransformBlock
        expected?: string
        minimum?: number
        maximum?: number
        inclusive?: boolean
        choices?: (string | boolean | number)[]
        outputField?: string
        availableFields?: { field: string; operators: readonly string[]; type: string }[]
        filterableCount?: number
        fieldsTruncated?: true
        control?: { field?: string; operator?: string }
    }
}

type Issue = z.ZodError["issues"][number]

export function withoutBinding(issue: Feedback) {
    if (!issue.constraint?.binding) return issue
    const { binding: _binding, ...constraint } = issue.constraint
    return { ...issue, constraint }
}
type Detail = Pick<Feedback, "reason" | "constraint">

function choicesOf(values: readonly unknown[], fallback: string): Detail {
    const choices = values.filter((v): v is string | boolean | number =>
        (typeof v === "string" || typeof v === "number" || typeof v === "boolean") && diagnosticFields.choices.has(v))
    if (!choices.length || choices.length !== values.length || choices.length > 32) return { reason: fallback }
    const reason = choices.length === 1 ? "此处必须使用 " + choices[0] + "。" : "取值不在当前工具允许的选项内。"
    return { reason, constraint: { choices } }
}

function size(issue: Extract<Issue, { code: "too_small" | "too_big" }>): Detail {
    const limit = Number(issue.code === "too_small" ? issue.minimum : issue.maximum)
    const subject = issue.origin === "array" ? "元素数量" : issue.origin === "string" ? "字符数" : "数值"
    const operation = issue.exact ? "必须等于" : issue.code === "too_small"
        ? issue.inclusive === false ? "必须大于" : "不能小于"
        : issue.inclusive === false ? "必须小于" : "不能大于"
    const bound = issue.exact ? { minimum: limit, maximum: limit }
        : issue.code === "too_small" ? { minimum: limit } : { maximum: limit }
    return { reason: subject + operation + limit + "。", constraint: { ...bound, inclusive: issue.inclusive !== false } }
}

// Never forward the rejected input, an unknown property name, a Zod message or
// a driver exception. Custom rules explicitly opt in with static public text.
function describe(issue: Issue): Detail {
    switch (issue.code) {
        case "custom":
            if (typeof issue.params?.publicReason === "string") {
                const layout = issue.params.layout === undefined ? undefined : layoutConstraintSchema.safeParse(issue.params.layout).data
                const pageFilter = issue.params.pageFilter && pageFilterIssueSchema.safeParse(issue.params.pageFilter).data
                if (pageFilter) return { reason: issue.params.publicReason, constraint: { pageFilter } }
                const kind = issue.params.bindingKind === undefined ? undefined : bindingKindSchema.safeParse(issue.params.bindingKind).data
                return { reason: issue.params.publicReason, ...(layout && { constraint: { layout } }),
                    ...(kind && { constraint: { binding: { kind } } }) }
            }
            break
        case "invalid_type": return { reason: "缺少参数或类型错误，需要 " + issue.expected, constraint: { expected: issue.expected } }
        case "too_big": case "too_small": return size(issue)
        case "invalid_value": return choicesOf(issue.values, "使用该位置协议中列出的合法选项。")
        case "invalid_format": return { reason: issue.format === "uuid" ? "需要完整的 UUID。" : "格式不符合协议要求。" }
        case "invalid_union": return choicesOf("options" in issue && issue.options || [], "对象结构与所选操作或类型不符。")
        case "invalid_key": return { reason: "映射键不符合当前参数的命名规则。" }
        case "unrecognized_keys": return { reason: "包含协议未声明的属性，只提交工具允许的字段。" }
    }
    return { reason: "参数组合不符合当前工具协议，核对模式、必填项和互斥项。" }
}

// A truncated location describes a region, never an exact edit target.
export function feedbackPath(path: readonly PropertyKey[]) {
    const safe = diagnosticFields.pathOf(path)
    if (safe.length < path.length) safe[safe.length - 1] = "*"
    return safe
}

// Nested union errors use branch-relative paths. Only descend when the submitted
// keys fit exactly one strict branch. Never guess between ambiguous alternatives.
function issuesAt(issues: readonly Issue[], prefix: readonly PropertyKey[], output: Feedback[]) {
    for (const issue of issues) {
        if (output.length >= 6) break
        const path = [...prefix, ...issue.path]
        if (issue.code === "invalid_union") {
            const branches = issue.errors.filter(errors => errors.length &&
                !errors.some(child => child.code === "unrecognized_keys" && !child.path.length))
            if (branches.length === 1) {
                issuesAt(branches[0]!, path, output)
                continue
            }
        }
        output.push({ code: issue.code, path: feedbackPath(path), stage: "contract", ...describe(issue),
            ...(issue.code === "unrecognized_keys" && { unknownCount: issue.keys.length }) })
    }
}

export function schemaFeedback(error: z.ZodError, prefix: readonly (string | number)[] = []): Feedback[] {
    const output: Feedback[] = []
    issuesAt(error.issues, prefix, output)
    return output
}

// Resolve allowed fields from the exact strict object that failed, including
// a selected union branch. Neither arbitrary keys nor submitted values escape.
export function parseToolInput<T extends z.ZodType>(schema: T, input: unknown) {
    const keys = new Map<string, string[] | undefined>()
    const parsed = schema.safeParse(input, { error(issue) {
        if (issue.code === "unrecognized_keys") {
            const names = objectFields(issue.inst)
            const key = JSON.stringify(issue.path)
            // Ambiguous branches cannot authorize a local correction.
            keys.set(key, keys.has(key) ? undefined : names)
        }
        return undefined
    } })
    if (parsed.success) return parsed
    const validation = schemaFeedback(parsed.error)
    for (const issue of validation) {
        const allowed = issue.code === "unrecognized_keys" && keys.get(JSON.stringify(issue.path))
        if (allowed && allowed.every(key => diagnosticFields.names.has(key))) {
            issue.reason = allowed.length ? "此对象只允许以下属性 " + allowed.join("、") + "。" : "此对象不接受额外属性。"
            if (allowed.length) issue.allowedProperties = allowed
        }
    }
    return { success: false as const, validation }
}

export function draftSchemaIssues(error: z.ZodError): WorkspaceDraftIssue[] {
    return schemaFeedback(error).map(({ path, code, reason, constraint }) => ({
        code: "invalid_document", path, rule: draftRuleSchema.safeParse(code).data, message: reason,
        diagnostic: { code, reason, stage: "contract", ...(constraint && { constraint }) },
    }))
}

// Construct at the validation site, with a static reason for this specific
// constraint. A draft's general message may contain private confirmation text.
export function draftIssue(code: "invalid_document" | "invalid_binding" | "invalid_filter",
    path: WorkspaceDraftIssue["path"], reason: string, cause?: "unchanged" | "edit_constraint"): WorkspaceDraftIssue {
    return { code, path, message: reason, diagnostic: { code: cause ?? code, reason, stage: code === "invalid_document" ? "contract" : "binding" } }
}

const failureReasons = {
    invalid_document: "请核对当前操作的目标和参数约束。",
    invalid_binding: "请核对当前授权的字段、所属查询与组件绑定。",
    invalid_filter: "请保留原筛选条件及其查询、字段和运算的绑定。",
    unconfirmed_query_value: "此变更需要用户确认。",
}

export const DRAFT_FEEDBACK_LIMIT = 6

export function draftFeedback(issues: readonly Pick<WorkspaceDraftIssue, "code" | "path" | "rule" | "diagnostic">[]): Feedback[] {
    return issues.slice(0, DRAFT_FEEDBACK_LIMIT).map(issue => {
        const path = feedbackPath(issue.path)
        if (issue.diagnostic) {
            const { code, stage, reason, constraint } = issue.diagnostic
            return { path, code, stage, reason, ...(constraint && { constraint }) }
        }
        return { code: issue.rule ?? issue.code, path, reason: failureReasons[issue.code], stage: issue.code === "invalid_document" ? "contract" : "binding" }
    })
}

// Draft validators work relative to the document. Both a proposed document
// and a pre-submit check use the same envelope and the same public paths.
export function workspaceFeedback(issues: readonly WorkspaceDraftIssue[]) {
    return draftFeedback(issues).map(issue => {
        const root = issue.path[0]
        if (["candidate", "target", "independent", "mode", "presentation"].includes(String(root))) return issue
        return { ...issue, path: ["candidate", ...issue.path] }
    })
}

const feedback = new WeakMap<object, Feedback[]>()
export function rejectedInput(issues: Feedback[], reason: "ai_invalid_tool_call" | "ai_invalid_response" | "ai_invalid_reference" = "ai_invalid_tool_call") {
    const error = aiFailure(reason)
    feedback.set(error, issues)
    return error
}

export function rejectionFeedback(error: unknown) {
    return error && typeof error === "object" ? feedback.get(error) : undefined
}
