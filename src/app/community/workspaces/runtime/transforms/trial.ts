import { ApiError } from "@/services/api/http"
import { reportRuntime } from "@/services/api/log-center"
import { readWorkspaceRows } from "@/services/api/workspaces"
import { authorizeTrial } from "@/services/api/transforms"
import { transformCandidateSchema, type TransformCandidate } from "@shared/schemas/transform-edit"
import type { TransformRepairRequest } from "@shared/schemas/transform-access"
import { stableTransformGrouping, transformOutput } from "@shared/schemas/browser-transform"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { QueryContext } from "../use-workspace-component"
import { projectTransform, type ScriptComponent } from "./project"
import { foreground, privateKey, runtimeVersion, transformScheduler } from "./runtime"

export type Editable = Exclude<ScriptComponent, { type: "count" | "placeholder" }>
export type TrialTarget = { context: QueryContext; params: WorkspaceRuntimeParams; component: Editable }

export function targetFields({ context, component }: Pick<TrialTarget, "context" | "component">) {
    const doc = context.document
    const query = doc.queries.find(q => q.id === component.queryId)
    if (!query || !stableTransformGrouping(component, query)) return []
    const fields = component.type === "metric" ? [component.field]
        : component.type === "chart" ? [component.yField, component.xField].filter(field => transformOutput(component, field))
        : query.fields
    return component.type === "table" ? fields.filter(field => !component.columns?.some(c => c.field === field && c.hidden)) : fields
}

function releasingRule(component: Editable, field: string): Editable {
    if (component.type !== "table") return component
    return { ...component, columns: component.columns?.map((col) =>
        col.field === field ? { ...col, displayPlan: undefined } : col) }
}

export class ScriptCheckError extends Error {
    readonly code: TransformRepairRequest["code"]

    constructor(message: string, code: TransformRepairRequest["code"] = "contract_invalid") {
        super(message)
        this.code = code
    }
}

export async function checkSyntax(candidate: TransformCandidate, signal: AbortSignal) {
    if (!transformCandidateSchema.safeParse(candidate).success) throw new Error("请检查目标字段和脚本内容，源码最多 16 KiB。")
    const { output, scope } = candidate.spec
    const { runSandbox } = await import("./sandbox")
    const check = await runSandbox({ scope, output, source: candidate.source, checkOnly: true, inputs: [] }, signal)
    if (!check.ok) {
        switch (check.code) {
            case "syntax_invalid": throw new ScriptCheckError("JavaScript 语法有误，请检查括号、引号和函数体。", "syntax_invalid")
            case "entry_missing": throw new ScriptCheckError("未找到可调用的函数。请填写完整的函数，例如 input => input。")
            case "entry_ambiguous": throw new ScriptCheckError("找到多个函数，请在最后一行单独写出要调用的函数名。")
            case "entry_async": throw new ScriptCheckError("显示脚本只支持同步函数，请去掉 async 或生成器标记 *。")
            case "limit": throw new Error("检查超时或超出资源限制，请简化脚本。")
        }
        throw new Error("无法启动隔离环境，请检查浏览器和部署配置。")
    }
}

export async function tryTransform({ context, params, component }: TrialTarget, candidate: TransformCandidate, signal: AbortSignal, proposalRef?: string, consume?: () => void) {
    const generation = runtimeVersion()
    const check = () => {
        if (!foreground() || generation !== runtimeVersion() || signal.aborted) throw new Error("试运行已失效，请重试。")
    }
    check()
    await checkSyntax(candidate, signal)
    check()
    const { scope, document } = context
    const { source, spec } = candidate
    const query = document.queries.find((q) => q.id === component.queryId)
    if (!query || scope.kind === "version") throw new Error("当前组件无法试运行。")
    const workspace = scope.kind === "draft" ? scope.baseline?.id ?? scope.instance : scope.version.id
    const request = await readWorkspaceRows(context, component.id, params, signal, component.type === "table", true)
    check()
    if (!request.rows.length) throw new Error("当前结果为空，请先选择有数据的范围。")
    if (!request.transformRead) throw new Error("未取得当前数据的授权，请刷新后重试。")
    const start = performance.now()
    const grant = await authorizeTrial({ ...candidate, read: request.transformRead, confirmed: true, proposalRef }, signal)
    check()
    consume?.()
    const deadline = start + grant.ttlMs
    if (performance.now() >= deadline) throw new Error("试运行授权已过期，请重试。")
    const projected = projectTransform(releasingRule(component, spec.target), query, spec, grant.fields, request.rows)
    if (!projected) throw new Error("输入字段不可用或超出处理上限，请检查字段或缩小范围。")
    if (!projected.inputs.length) throw new Error("当前没有匹配的记录，无法验证。")
    const key = privateKey(workspace, component.id, grant.digest)
    const result = await transformScheduler().run({ source, scope: spec.scope, output: spec.output,
        inputs: projected.inputs, checkOnly: false }, {
        key, batch: request.transformRead, explicit: true,
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.floor(deadline - performance.now())))]),
    })
    check()
    if (performance.now() >= deadline) throw new Error("试运行授权已过期，请重试。")
    if (!result.ok) {
        const saved = scope.kind === "draft" ? scope.baseline : scope.version
        if (saved) reportRuntime(saved, "script_trial_failure", component.id)
        if (result.code === "limit") throw new Error("执行超时或超出资源限制，已停止。")
        if (result.code === "contract_invalid") {
            const type = spec.output === "number" ? "有限数值" : "字符串"
            const expected = spec.scope === "page"
                ? "请按原顺序返回等长的 { index, value } 数组，value 应为" + type + "或 null。"
                : "请返回" + type + "或 null。"
            throw new Error("试运行失败，" + expected + (spec.scope === "value" ? "" : "请检查引用的字段是否仍可读取。"))
        }
        if (spec.scope !== "value" && result.code === "runtime_error") {
            throw new Error("试运行失败，请检查引用的字段是否仍可读取，以及空值处理逻辑。")
        }
        throw new Error("试运行失败，请检查输入和函数逻辑。原配置未改变。")
    }
    return { grant, deadline, key, values: projected.restore(result.values) }
}
export type Trial = Awaited<ReturnType<typeof tryTransform>>

export function trialError(error: unknown) {
    if (error instanceof ApiError) return error.message
    return error instanceof Error ? error.message : "操作失败，请重试。"
}
