import type { TransformExample } from "@shared/schemas/transform-preview"
import type { ApiPageData } from "../api-page"
import { ApiError } from "@/services/api/http"
import { reportRuntime } from "@/services/api/log-center"
import { readWorkspaceRows } from "@/services/api/workspaces"
import { authorizeTrial } from "@/services/api/transforms"
import { transformCandidateSchema, type TransformCandidate } from "@shared/schemas/transform-edit"
import type { TransformRepairRequest } from "@shared/schemas/transform-access"
import { chartFrame } from "@/components/workspace-blocks/chart/derived"
import { transformOutput } from "@shared/schemas/browser-transform"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { QueryContext } from "../use-workspace-component"
import { projectTransform, type ScriptComponent } from "./project"
import { foreground, privateKey, runtimeVersion, transformScheduler } from "./runtime"

export type Editable = Exclude<ScriptComponent, { type: "placeholder" }>
export type TrialTarget = {
    context: QueryContext; params: WorkspaceRuntimeParams; component: Editable
    readSnapshot?: (signal: AbortSignal) => Promise<ApiPageData>
}

export function targetFields({ context, component }: Pick<TrialTarget, "context" | "component">) {
    const doc = context.document
    const query = doc.queries.find(q => q.id === component.queryId)
    if (!query) return []
    const fields = component.type === "count" ? ["count"] : component.type === "metric" ? [component.field]
        : component.type === "chart" ? query.fields.filter(field => transformOutput(component, field))
        : query.fields
    return component.type === "table" ? fields.filter(field => !component.columns?.some(c => c.field === field && c.hidden)) : fields
}

export class ScriptCheckError extends Error {
    readonly code: TransformRepairRequest["code"]

    constructor(message: string, code: TransformRepairRequest["code"] = "contract_invalid") {
        super(message)
        this.code = code
    }
}

export async function checkSyntax(candidate: TransformCandidate, signal: AbortSignal) {
    if (!transformCandidateSchema.safeParse(candidate).success) throw new Error("请检查目标字段和脚本内容。")
    const { output, scope } = candidate.spec
    const key = crypto.randomUUID()
    const check = await transformScheduler().run({ scope, output, source: candidate.source, checkOnly: true, inputs: [] },
        { key, batch: key, signal, explicit: true })
    if (!check.ok) {
        switch (check.code) {
            case "syntax_invalid": throw new ScriptCheckError("脚本语法有误，请让助手重新生成。", "syntax_invalid")
            case "entry_missing": throw new ScriptCheckError("未找到可调用的函数，请让助手重新生成。")
            case "entry_ambiguous": throw new ScriptCheckError("脚本包含多个函数，无法确定调用入口。请让助手明确入口。")
            case "entry_async": throw new ScriptCheckError("显示脚本只支持同步函数，请让助手改用同步函数。")
            case "limit": throw new Error("检查超时或超出资源限制，可让助手简化脚本。")
        }
        throw new Error("无法启动隔离环境，请检查浏览器和部署配置。")
    }
}

// Runs before any data access. Only a fixed diagnosis code can leave this step.
export async function checkExample({ source, spec }: TransformCandidate, example: TransformExample, signal: AbortSignal) {
    const fields = spec.fields ?? [spec.target]
    if (example.inputs.some(row => Object.keys(row).length !== fields.length || fields.some(name => !Object.hasOwn(row, name))))
        throw new ScriptCheckError("模拟输入与声明的字段不一致。")
    const key = crypto.randomUUID()
    const result = await transformScheduler().run({
        source, scope: spec.scope, output: spec.output, checkOnly: false, inputs: example.inputs,
        ...(spec.lookup && { lookup: { field: spec.target, entries: [] } }),
    }, { key, batch: key, signal, explicit: true })
    if (!result.ok && ["unavailable", "cancelled", "limit"].includes(result.code))
        throw new Error("模拟检查未完成。")
    if (!result.ok || result.values.some((value, index) => example.expected &&
        example.expected[index] !== (value !== null && typeof value === "object" ? value.text : value)))
        throw new ScriptCheckError("脚本未通过所附模拟输入检查。")
}

type TrialRows = Awaited<ReturnType<typeof readWorkspaceRows>>
// One click may preview many scripts against one snapshot. The map never
// outlives the preview operation, and no results survive in the scheduler.
export type TrialReads = Map<string, { snapshot: TrialTarget; data: TrialRows }>

export async function tryTransform(target: TrialTarget, candidate: TransformCandidate, signal: AbortSignal,
    proposalRef?: string, reads?: TrialReads) {
    const { context, params, component, readSnapshot } = target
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
    const attempt = await transformScheduler().schedule(crypto.randomUUID(), signal, async (current, execute) => {
        check()
        // An API trial must never repeat a potentially external request.
        const cached = reads?.get(component.id)
        if (cached && (cached.snapshot.context.document !== document || cached.snapshot.component !== component ||
            JSON.stringify(cached.snapshot.params) !== JSON.stringify(params))) throw new Error("读取范围已变化，请重新试运行。")
        const request = query.api ? await readSnapshot?.(current) : cached?.data ?? await readWorkspaceRows(context, component.id, params,
            current, component.type === "table" || component.type === "chart", true)
        check()
        current.throwIfAborted()
        if (!request) throw new Error("请先读取接口数据，再用当前结果试运行。")
        if (!request.rows.length) throw new Error("当前结果为空，请先选择有数据的范围。")
        if (!request.transformRead) throw new Error("未取得当前数据的授权，请刷新后重试。")
        if (!("partial" in request)) reads?.set(component.id, { snapshot: target, data: request })
        const start = performance.now()
        const grant = await authorizeTrial({ ...candidate, read: request.transformRead, confirmed: true, proposalRef }, current)
        check()
        current.throwIfAborted()
        const deadline = start + grant.ttlMs
        if (performance.now() >= deadline) throw new Error("试运行授权已过期，请重试。")
        const projected = projectTransform(component, query, spec, grant.fields, request.rows, chartFrame(params, request))
        if (!projected) throw new Error("输入字段不可用或超出处理上限，请检查字段或缩小范围。")
        if (!projected.inputs.length) throw new Error("当前没有匹配的记录，无法验证。")
        const key = privateKey(workspace, component.id, grant.digest)
        const result = await execute({ source, scope: spec.scope, output: spec.output,
            ...(grant.dictionary && { lookup: { field: spec.target, entries: grant.dictionary } }),
            inputs: projected.inputs, checkOnly: false }, {
            key, batch: request.transformRead, explicit: true,
            signal: AbortSignal.timeout(Math.max(0, Math.floor(deadline - performance.now()))),
        })
        return { result, grant, deadline, key, projected }
    })
    if (!attempt) throw new Error("试运行已失效，请重试。")
    const { result, grant, deadline, key, projected } = attempt
    check()
    if (performance.now() >= deadline) throw new Error("试运行授权已过期，请重试。")
    if (!result.ok) {
        const saved = scope.kind === "draft" ? scope.baseline : scope.version
        if (saved) reportRuntime(saved, "script_trial_failure", component.id)
        if (result.code === "limit") throw new Error("执行超时或超出资源限制，已停止。")
        if (result.code === "contract_invalid") {
            const type = spec.output === "number" ? "有限数值" : "字符串"
            const options = type + (spec.output === "text" ? "、合法展示对象" : "") + "或 null。"
            const expected = spec.scope === "page"
                ? "请按原顺序返回等长的 { index, value } 数组，value 应为" + options
                : "请返回" + options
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
