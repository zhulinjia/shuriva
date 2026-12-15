import { useContext, useEffect, useId, useRef, useState, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { browserSession } from "@/services/api/session-lifecycle"
import { editTransform, pauseTransform } from "@/services/api/transforms"
import { transformOutput, transformSpec, type TransformSpec } from "@shared/schemas/browser-transform"
import type { TransformSourceRequest } from "@shared/schemas/transform-access"
import type { TransformCandidate } from "@shared/schemas/transform-edit"
import { useRuntimeGeneration } from "./use-display"
import { TransformHost } from "./host"
import { foreground, privateKey, runtimeVersion, transformScheduler, watchRuntime } from "./runtime"
import { checkSyntax, trialError, tryTransform, type Trial, type TrialTarget } from "./trial"

type EditorProps = TrialTarget & { updatedAt: number; close: (applied?: boolean) => void; refresh: () => void; ready: boolean }
type FieldProps = EditorProps & { field: string; candidate?: TransformCandidate }
type Action = "check" | "trial" | "apply" | "remove" | "pause"

function targetFields({ context, component }: TrialTarget) {
    if (component.type === "metric") return [component.field]
    if (component.type === "chart") return [component.yField, component.xField].filter((field) => transformOutput(component, field))
    const fields = context.document.queries.find((q) => q.id === component.queryId)?.fields ?? []
    return fields.filter((field) => component.type !== "table" || !component.columns?.some((c) => c.field === field && c.hidden))
}

export default function TransformEditor({ finalFocus, ...props }: EditorProps & { finalFocus?: RefObject<HTMLButtonElement | null> }) {
    const { component, close } = props
    const host = useContext(TransformHost)!
    const candidate = host.candidate?.componentId === component.id ? host.candidate : undefined
    const fields = targetFields(props)
    const [manualField, setField] = useState(component.transforms?.[0]?.target ?? fields[0])
    const field = candidate?.spec.target ?? manualField
    const [saving, setSaving] = useState(false)
    const saved = props.context.scope.kind === "saved" ? props.context.scope.version
        : props.context.scope.kind === "draft" ? props.context.scope.baseline : undefined
    const digest = component.transforms?.find((binding) => binding.target === field)?.digest
    const fieldKey = JSON.stringify([saved?.id, saved?.revision, component.id, field, digest, host.enabled, candidate && host.proposalRef])
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !saving) close() }}>
            <DialogContent
                finalFocus={finalFocus}
                className="flex max-h-[calc(100dvh-1.5rem)] min-w-0 flex-col gap-0 p-0 sm:max-w-3xl data-open:animate-none data-closed:animate-none"
                overlayClassName="bg-black/25 supports-backdrop-filter:backdrop-filter-none data-open:animate-none data-closed:animate-none"
                showCloseButton={!saving}
            >
                <DialogHeader className="shrink-0 gap-1.5 border-b px-4 py-3 sm:px-5 sm:py-4">
                    <div className="flex min-w-0 items-center gap-2 pr-7">
                        <DialogTitle className="shrink-0">显示脚本</DialogTitle>
                        <span className="truncate text-label text-muted-foreground" title={component.title}>{component.title}</span>
                    </div>
                    <DialogDescription className="text-xs">
                        仅改变当前组件的显示。搜索、筛选、排序和导出仍用原值。
                    </DialogDescription>
                </DialogHeader>
                <FieldEditor key={fieldKey} {...props} field={field} fields={fields} onField={setField}
                    candidate={candidate} saving={setSaving} />
            </DialogContent>
        </Dialog>
    )
}

type FieldEditorProps = FieldProps & {
    fields: string[]
    onField: (name: string) => void
    saving: (value: boolean) => void
}

// Keep the source local to the open field. A new field, session or revision
// cannot reuse a previous response, even if the first request finishes late.
function useEditorSource(request: TransformSourceRequest | undefined, candidate?: TransformCandidate) {
    const { workspaceId, revision, componentId, target, digest } = request ?? {}
    const epoch = useRuntimeGeneration(!!request)
    const [session] = useState(() => browserSession.generation)
    const [attempt, retry] = useState(0)
    const [source, setSource] = useState<string | undefined>(candidate?.source ?? (request ? undefined : ""))
    const [failed, setFailed] = useState<{ epoch: string; message: string }>()
    useEffect(() => {
        if (!workspaceId || !revision || !componentId || !target || !digest) return
        if (session !== browserSession.generation || !foreground()) return
        const controller = new AbortController()
        const current = () => !controller.signal.aborted && runtimeVersion() === epoch
        void editTransform({ workspaceId, revision, componentId, target, digest }, controller.signal).then(
            (result) => { if (current()) setSource(result.source) },
            (reason) => { if (current()) setFailed({ epoch, message: trialError(reason) }) },
        )
        return () => controller.abort()
    }, [workspaceId, revision, componentId, target, digest, epoch, session, attempt])
    const loadError = request && !navigator.onLine ? "当前离线，联网后会重新加载脚本。"
        : failed?.epoch === epoch ? failed.message : undefined
    return {
        source, setSource, loadError,
        reload() { setFailed(undefined); retry((n) => n + 1) },
    }
}

function useScriptEditor(props: FieldEditorProps) {
    const { component, context, field, candidate, close, refresh } = props
    const host = useContext(TransformHost)!
    const bound = component.transforms?.find((b) => b.target === field)
    const scope = context.scope
    const saved = scope.kind === "saved" ? scope.version : scope.kind === "draft" ? scope.baseline : undefined
    const [spec, setSpec] = useState<TransformSpec>(() => candidate?.spec ?? (bound ? transformSpec(bound) : {
        version: 1, kind: "browser-js", target: field, scope: "value",
        output: transformOutput(component, field) === "number" ? "number" : "text",
    }))
    const readSaved = !!(host.enabled && !candidate && bound && saved)
    const { source, setSource, loadError, reload } = useEditorSource(readSaved ? {
        workspaceId: saved.id, revision: saved.revision, componentId: component.id, target: field, digest: bound.digest,
    } : undefined, candidate)
    const [accepted, setTrial] = useState<(Trial & { updatedAt: number })>()
    const trial = accepted?.updatedAt === props.updatedAt && props.ready ? accepted : undefined
    if (accepted && !trial) setTrial(undefined)
    const [error, setError] = useState("")
    const [notice, setNotice] = useState(candidate ? host.note ?? "" : "")
    const proposal = useRef(candidate ? host.proposalRef : undefined)
    const [remove, setRemove] = useState(false)
    const [busy, setBusy] = useState<Action>()
    const operation = useRef<{ controller: AbortController; publishing: boolean } | null>(null)
    useEffect(() => {
        const leave = watchRuntime(() => {
            setTrial(undefined)
            setSource(readSaved ? undefined : "")
            setNotice("")
            // A sent write cannot be cancelled. Keep the dialog locked until the server replies.
            if (operation.current?.publishing) return
            operation.current?.controller.abort()
            setBusy(undefined)
            setError("页面状态已变化，请重新检查并试运行。")
        })
        return () => { leave(); operation.current?.controller.abort() }
    }, [readSaved, setSource])
    useEffect(() => {
        if (!trial) return
        const timer = window.setTimeout(() => {
            setTrial(undefined)
            setError("本次预览授权已过期，请重新试运行。")
        }, Math.max(0, trial.deadline - performance.now()))
        return () => clearTimeout(timer)
    }, [trial])

    function reset() {
        setError("")
        setNotice("")
        setTrial(undefined)
        setRemove(false)
    }
    async function act(action: Action) {
        if (source === undefined && action !== "pause" && action !== "remove") return
        if (busy || (operation.current && !operation.current.controller.signal.aborted)) return
        const controller = new AbortController()
        const { signal } = controller
        const componentId = component.id
        const input = { componentId, spec, source: source ?? "" }
        const publishing = action === "apply" || action === "remove"
        operation.current = { controller, publishing }
        props.saving(publishing)
        setBusy(action)
        reset()
        try {
            if (action === "apply" && trial) {
                if (!foreground() || performance.now() >= trial.deadline || !props.ready) throw new Error("请重新试运行。")
                const { digest, bindingFingerprint, trial: ticket } = trial.grant
                await host.commit({ digest, fingerprint: bindingFingerprint, change: {
                    ...input, action: "apply", priorDigest: bound?.digest ?? null, confirmed: true, trial: ticket,
                } })
                transformScheduler().resume(trial.key)
                if (bound?.digest === digest && !signal.aborted) refresh()
                close(true)
            } else if (action === "trial") {
                const result = await tryTransform(props, input, signal, proposal.current, () => { proposal.current = undefined })
                if (!signal.aborted) setTrial({ ...result, updatedAt: props.updatedAt })
            } else if (action === "check") {
                await checkSyntax(input, signal)
                if (!signal.aborted) setNotice("语法检查通过，尚未读取数据。")
            } else if (bound && saved) {
                const key = { componentId, target: field, digest: bound.digest }
                const body = { ...key, workspaceId: saved.id, revision: saved.revision }
                if (action === "pause") {
                    transformScheduler().pause(privateKey(saved.id, componentId, bound.digest))
                    if (navigator.onLine) {
                        await pauseTransform(body)
                        setNotice("脚本已暂停，重新启用需试运行。")
                    } else setNotice("本设备已暂停，联网后可暂停其他设备。")
                    refresh()
                } else if (action === "remove") {
                    await host.commit({ digest: bound.digest, change: { action: "remove", ...key } })
                    close()
                }
            }
        } catch (reason) {
            if (!signal.aborted) setError(action === "pause" ? "本设备已暂停，未确认其他设备的状态。" : trialError(reason))
            if (action === "pause") refresh()
        } finally {
            if (operation.current?.controller === controller) {
                operation.current = null
                if (publishing) props.saving(false)
                if (!signal.aborted) setBusy(undefined)
            }
        }
    }
    const canRun = host.enabled && !!source?.trim() && !busy && !host.locked
    return {
        host, bound, spec, source, loadError, reload, busy, trial, error, notice, remove, canRun, act,
        changeSpec(next: TransformSpec) { reset(); setSpec(next) },
        changeSource(next: string) { reset(); setSource(next) },
        confirmRemoval() { if (remove) void act("remove"); else setRemove(true) },
    }
}

function FieldEditor(props: FieldEditorProps) {
    const { component, field, candidate, close } = props
    const id = useId()
    const { host, bound, spec, source, loadError, reload, busy, trial, error, notice, remove, canRun, act,
        changeSpec, changeSource, confirmRemoval } = useScriptEditor(props)
    const different = bound && (bound.scope !== spec.scope || bound.output !== spec.output)
    const replacing = component.type === "table" && component.columns?.some((c) => c.field === field && c.displayPlan)
    const targetId = useId()
    const scopeId = useId()
    const outputId = useId()
    const multi = spec.scope !== "value"
    const metric = component.type === "metric"
    return (
        <>
            <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 sm:px-5">
                <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="col-span-2 min-w-0 space-y-1.5 sm:col-span-1">
                        <label htmlFor={targetId} className="block text-label">目标字段</label>
                        <NativeSelect id={targetId} className="w-full min-w-0" value={field} title={field} autoFocus={!candidate}
                            disabled={!!busy || !!candidate} onChange={(event) => props.onField(event.target.value)}>
                            {props.fields.map((name) => (
                                <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>
                            ))}
                        </NativeSelect>
                    </div>
                    {host.enabled && <>
                        <div className="min-w-0 space-y-1.5">
                            <label htmlFor={scopeId} className="block text-label">处理范围</label>
                            <NativeSelect id={scopeId} className="w-full" value={spec.scope} disabled={!!busy} onChange={(e) => {
                                const scope = e.target.value as TransformSpec["scope"]
                                changeSpec({ ...spec, scope })
                            }}>
                                <NativeSelectOption value="value">单个值</NativeSelectOption>
                                <NativeSelectOption value="row">同一行</NativeSelectOption>
                                {(component.type === "chart" || component.type === "table") &&
                                    <NativeSelectOption value="page">当前结果</NativeSelectOption>}
                            </NativeSelect>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <label htmlFor={outputId} className="block text-label">返回类型</label>
                            {metric ? (
                                <NativeSelect id={outputId} className="w-full" value={spec.output} disabled={!!busy}
                                    onChange={(e) => changeSpec({ ...spec, output: e.target.value as TransformSpec["output"] })}>
                                    <NativeSelectOption value="text">纯文本</NativeSelectOption>
                                    <NativeSelectOption value="number">数值</NativeSelectOption>
                                </NativeSelect>
                            ) : <output id={outputId} className="flex h-8 items-center rounded-lg bg-muted/60 px-2.5 text-sm">
                                {spec.output === "text" ? "纯文本" : "数值"}
                            </output>}
                        </div>
                    </>}
                </div>
                {host.enabled && <>
                    {different && bound && <ScopeChange previous={bound} next={spec} />}
                    {replacing && <p className="text-label text-destructive">启用将替换本列的显示规则。试运行会读取原值。</p>}
                    <div className={trial ? "grid min-w-0 gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]" : "space-y-3"}>
                        <div className="min-w-0 space-y-1.5">
                            <div className="flex items-center justify-between">
                                <label htmlFor={id} className="text-label">脚本源码</label>
                                <span className="text-caption text-muted-foreground">JavaScript</span>
                            </div>
                            <Textarea id={id} aria-describedby={id + "-hint"} value={source ?? ""} spellCheck={false}
                                autoComplete="off" disabled={!!busy || source === undefined}
                                className="h-[clamp(8rem,29dvh,16rem)] field-sizing-fixed resize-none bg-muted/25 p-3 font-mono text-xs leading-5 md:text-xs"
                                placeholder={source !== undefined ? exampleSource(spec) : loadError ? "源码加载失败" : "正在加载脚本…"}
                                onChange={(event) => changeSource(event.target.value)} />
                        </div>
                        {trial && <TrialPreview values={trial.values} />}
                    </div>
                    <p id={id + "-hint"} className="text-caption text-muted-foreground">
                        支持匿名函数、具名函数和箭头函数，参数名自定。
                        {spec.scope === "page" ? "每次查询自动传入当前结果的全部已授权字段。用 map 的第二个参数获取行号，按原顺序返回等长的 { index, value } 数组。"
                            : multi ? '每次查询自动传入同一行的全部已授权字段。字段名含空格时用 row["字段名"]。' : "参数是当前字段的原值。"}
                        {spec.scope === "page" ? "value" : "返回值"}可为 null。
                    </p>
                    {loadError && <div role="alert" className="flex items-center gap-2 text-label text-destructive">
                        <span className="min-w-0 wrap-anywhere">{loadError}</span>
                        <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={reload}>重新加载</Button>
                    </div>}
                    {!trial && <p className="text-caption text-muted-foreground">试运行会刷新当前数据，在浏览器中执行，不修改数据库。</p>}
                </>}
                {!props.ready && <p className="text-label text-muted-foreground">请先加载当前数据。有关联时，请在上级表格选择一条记录。</p>}
                {!host.enabled && <p className="text-label">实例已关闭脚本运行。仍可暂停或移除已有配置。</p>}
            </div>
            <div className="shrink-0 space-y-2 border-t px-4 py-3 sm:px-5">
                {error && <p role="alert" className="text-label wrap-anywhere text-destructive">{error}</p>}
                {notice && <p role="status" className="text-label wrap-anywhere">{notice}</p>}
                {remove && <p role="alert" className="text-label">移除后会恢复原有格式，可能显示原值。</p>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                    {bound && !candidate && <div className="mr-auto flex gap-1">
                        <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => void act("pause")}>暂停脚本</Button>
                        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={!!busy || host.locked}
                            onClick={confirmRemoval}>{busy === "remove" ? "移除中…" : remove ? "确认移除" : "移除脚本"}</Button>
                    </div>}
                    <div className="flex flex-wrap justify-end gap-2">
                        <Button type="button" variant="ghost" size="sm" onClick={() => close()} disabled={busy === "apply" || busy === "remove"}>取消</Button>
                        {host.enabled && !remove && <>
                            {!trial && <Button type="button" variant="outline" size="sm" disabled={!canRun} onClick={() => void act("check")}>检查语法</Button>}
                            <Button type="button" size="sm" disabled={!canRun || !props.ready}
                                onClick={() => void act(trial ? "apply" : "trial")}>
                                {busy === "trial" ? "试运行中…" : busy === "apply" ? "保存中…" : trial ? (different ? "确认替换并启用" : "启用并应用") : "试运行"}
                            </Button>
                        </>}
                    </div>
                </div>
            </div>
        </>
    )
}

function exampleSource({ scope, output, target }: TransformSpec) {
    const member = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(target)
        ? "row." + target : "row[" + JSON.stringify(target) + "]"
    const convert = output === "text" ? "String" : "Number"
    if (scope === "page") return `function(rows) {
  return rows.map(function(row, index) {
    const value = ${member} == null ? null : ${convert}(${member})
    return { index, value }
  })
}`
    const key = scope === "row" ? member : "input"
    return `function(${scope === "row" ? "row" : "input"}) {
  if (${key} == null) return null
  return ${convert}(${key})
}`
}

function TrialPreview({ values }: Pick<Trial, "values">) {
    const preview = useRef<HTMLElement>(null)
    useEffect(() => {
        preview.current?.scrollIntoView({ block: "nearest" })
    }, [])
    return (
        <section ref={preview} className="min-w-0 space-y-1.5 text-label">
            <p role="status" className="font-medium">试运行成功 · 本次 {values.length} 行</p>
            <ol className="max-h-[clamp(8rem,29dvh,16rem)] list-decimal overflow-y-auto overscroll-contain rounded-lg border py-1 pr-2 pl-9 text-muted-foreground">
                {values.map((value, i) => <li key={i} className="py-1 whitespace-pre-wrap wrap-anywhere">
                    <span className="text-foreground">{value === undefined ? "未匹配" : value === null ? "—" : String(value)}</span>
                </li>)}
            </ol>
        </section>
    )
}

function describeScope(spec: TransformSpec) {
    const scope = { value: "单个值", row: "同一行", page: "当前结果" }[spec.scope]
    return [scope, spec.scope === "value" ? spec.target : "全部已授权字段", spec.output === "text" ? "文本" : "数值"].join(" · ")
}

function ScopeChange({ previous, next }: { previous: TransformSpec; next: TransformSpec }) {
    return <section className="space-y-1 rounded-md border bg-muted/40 p-3 text-label wrap-anywhere">
        <p className="font-medium">启用将替换原脚本，请核对处理范围和返回类型。</p>
        <p>原配置　{describeScope(previous)}</p>
        <p>新配置　{describeScope(next)}</p>
    </section>
}
