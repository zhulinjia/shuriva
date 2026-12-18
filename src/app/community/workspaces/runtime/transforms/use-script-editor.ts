import { useContext, useEffect, useRef, useState } from "react"
import { browserSession } from "@/services/api/session-lifecycle"
import { editTransform, pauseTransform } from "@/services/api/transforms"
import { transformOutput, transformSpec, type TransformSpec } from "@shared/schemas/browser-transform"
import type { TransformSourceRequest } from "@shared/schemas/transform-access"
import type { TransformCandidate } from "@shared/schemas/transform-edit"
import { useRuntimeGeneration } from "./use-display"
import { TransformHost } from "./host"
import { foreground, privateKey, runtimeVersion, transformScheduler, watchRuntime } from "./runtime"
import { checkSyntax, trialError, tryTransform, type Trial, type TrialTarget } from "./trial"

export type EditorProps = TrialTarget & { updatedAt: number; close: (applied?: boolean) => void; refresh: () => void; ready: boolean }
type FieldProps = EditorProps & { field: string; candidate?: TransformCandidate }
type Action = "check" | "trial" | "apply" | "remove" | "pause"

export type FieldEditorProps = FieldProps & {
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

function useScriptField(props: FieldEditorProps) {
    const { component, context, field, candidate } = props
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
    return { host, saved, bound, spec, setSpec, source, setSource, loadError, reload, readSaved }
}

function useEditorSession(
    props: FieldEditorProps, readSaved: boolean, setSource: ReturnType<typeof useEditorSource>["setSource"], initialNotice: string,
) {
    const [accepted, setTrial] = useState<(Trial & { updatedAt: number })>()
    const trial = accepted?.updatedAt === props.updatedAt && props.ready ? accepted : undefined
    if (accepted && !trial) setTrial(undefined)
    const [error, setError] = useState("")
    const [notice, setNotice] = useState(initialNotice)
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

    function begin(action: Action) {
        if (busy || (operation.current && !operation.current.controller.signal.aborted)) return
        const controller = new AbortController()
        const publishing = action === "apply" || action === "remove"
        operation.current = { controller, publishing }
        props.saving(publishing)
        setBusy(action)
        reset()
        return controller
    }

    function finish(controller: AbortController) {
        if (operation.current?.controller !== controller) return
        const { publishing } = operation.current
        operation.current = null
        if (publishing) props.saving(false)
        if (!controller.signal.aborted) setBusy(undefined)
    }

    return { trial, setTrial, busy, begin, finish, error, setError, notice, setNotice, remove, setRemove, reset }
}

export function useScriptEditor(props: FieldEditorProps) {
    const { component, field, candidate, close, refresh } = props
    const { host, saved, bound, spec, setSpec, source, setSource, loadError, reload, readSaved } = useScriptField(props)
    const { trial, setTrial, busy, begin, finish, error, setError, notice, setNotice, remove, setRemove, reset } =
        useEditorSession(props, readSaved, setSource, candidate ? host.note ?? "" : "")
    const proposal = useRef(candidate ? host.proposalRef : undefined)

    async function applyTrial(current: Trial, input: { componentId: string; spec: TransformSpec; source: string }, signal: AbortSignal) {
        if (!foreground() || performance.now() >= current.deadline || !props.ready) throw new Error("请重新试运行。")
        const { digest, bindingFingerprint, trial: ticket } = current.grant
        await host.commit({ digest, fingerprint: bindingFingerprint, change: {
            ...input, action: "apply", priorDigest: bound?.digest ?? null, confirmed: true, trial: ticket,
        } })
        transformScheduler().resume(current.key)
        if (bound?.digest === digest && !signal.aborted) refresh()
        close(true)
    }

    async function act(action: Action) {
        if (source === undefined && action !== "pause" && action !== "remove") return
        const controller = begin(action)
        if (!controller) return
        const { signal } = controller
        const componentId = component.id
        const input = { componentId, spec, source: source ?? "" }
        try {
            if (action === "apply" && trial) {
                await applyTrial(trial, input, signal)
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
            finish(controller)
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
