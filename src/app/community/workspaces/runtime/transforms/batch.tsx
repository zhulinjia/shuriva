import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { displayText } from "@shared/transform-result"
import type { ScriptWrite } from "@/services/api/transform-write"
import { TransformHost, type Host, type LiveTarget } from "./host"
import { foreground, transformScheduler } from "./runtime"
import { trialError, tryTransform, type Trial, type TrialReads } from "./trial"

type Collection = Map<string, LiveTarget>
type Result = { trial: Trial; target: LiveTarget; write: ScriptWrite }
type Props = { proposal: TransformProposal; host: Host; targets: Collection }

export function ScriptProvider({ proposal, host, children }: {
    proposal?: TransformProposal; host: Host | null; children: ReactNode
}) {
    const [targets] = useState<Collection>(() => new Map())
    if (!host || !proposal?.additional) return <TransformHost value={host}>{children}</TransformHost>
    function register(target: LiveTarget) {
        const id = target.component.id
        targets.set(id, target)
        return () => { if (targets.get(id) === target) targets.delete(id) }
    }
    return <TransformHost value={{ ...host, candidate: undefined, register }}>
        {children}
        <BatchPreview key={proposal.ref} host={host} targets={targets} proposal={proposal} />
    </TransformHost>
}

function BatchPreview({ proposal, host, targets }: Props) {
    const items = [proposal, ...proposal.additional ?? []]
    const [checked, setChecked] = useState(() => new Set(items.map(item => item.ref)))
    const [results, setResults] = useState(new Map<string, Result | string>())
    const [busy, setBusy] = useState<"trial" | "save">()
    const [error, setError] = useState("")
    const pending = useRef<AbortController | null>(null)
    useLayoutEffect(() => () => pending.current?.abort(), [])
    useLayoutEffect(() => {
        let deadline = Infinity
        for (const result of results.values()) {
            if (typeof result === "object") deadline = Math.min(deadline, result.trial.deadline)
        }
        if (!Number.isFinite(deadline)) return
        const timer = setTimeout(() => {
            const now = performance.now()
            const expired = new Set<string>()
            for (const [ref, result] of results)
                if (typeof result === "object" && result.trial.deadline <= now) expired.add(ref)
            setResults(current => {
                const next = new Map(current)
                for (const ref of expired) next.set(ref, "预览授权已过期，请重新试运行。")
                return next
            })
        }, Math.max(0, Math.ceil(deadline - performance.now())))
        return () => clearTimeout(timer)
    }, [results])
    const selected = items.filter(item => checked.has(item.ref))
    const ready = selected.length && selected.every(item => typeof results.get(item.ref) === "object")
    async function preview() {
        if (pending.current) return
        const controller = new AbortController()
        pending.current = controller
        setBusy("trial")
        setError("")
        const reads: TrialReads = new Map()
        for (const { candidate, ref } of selected) {
            if (controller.signal.aborted) return
            if (typeof results.get(ref) === "object") continue
            const target = targets.get(candidate.componentId)
            try {
                if (!target) throw new Error("当前组件数据尚不可用，请刷新后重试。")
                const trial = await tryTransform(target, candidate, controller.signal, ref, reads)
                const { digest, bindingFingerprint, trial: ticket } = trial.grant
                const prior = target.component.transforms?.find(binding => binding.target === candidate.spec.target)
                const write: ScriptWrite = { digest, fingerprint: bindingFingerprint, change: {
                    ...candidate, action: "apply", priorDigest: prior?.digest ?? null, confirmed: true, trial: ticket,
                } }
                setResults(current => new Map(current).set(ref, { trial, target, write }))
            } catch (e) {
                setResults(current => new Map(current).set(ref, trialError(e)))
            }
        }
        pending.current = null
        setBusy(undefined)
    }
    async function confirm() {
        setBusy("save")
        setError("")
        try {
            const accepted = selected.map(({ ref, candidate }) => {
                const result = results.get(ref)
                const current = targets.get(candidate.componentId)
                if (!foreground() || !result || typeof result === "string" || !current ||
                    current.updatedAt !== result.target.updatedAt || current.context.document !== result.target.context.document ||
                    JSON.stringify(current.params) !== JSON.stringify(result.target.params) || performance.now() >= result.trial.deadline)
                    throw new Error("试运行已失效，请重新试运行。")
                return result
            })
            await host.commit(accepted.map(result => result.write))
            for (const result of accepted) transformScheduler().resume(result.trial.key)
            host.dismiss?.(true)
        } catch (e) { setResults(new Map()); setError(trialError(e)) }
        finally { setBusy(undefined) }
    }
    return <Dialog open onOpenChange={open => { if (!open && busy !== "save") host.dismiss?.() }}>
        <DialogContent className="flex max-h-[90dvh] flex-col sm:max-w-2xl" showCloseButton={busy !== "save"}>
            <DialogHeader>
                <DialogTitle>核对 {items.length} 项显示脚本</DialogTitle>
                <DialogDescription>试运行使用已授权数据。确认后一次保存勾选的项目，未勾选的项目将放弃。</DialogDescription>
                {!busy && !results.size && !error && host.note && <p role="status" className="text-sm text-muted-foreground">{host.note}</p>}
            </DialogHeader>
            <div className="min-h-0 space-y-3 overflow-y-auto">
                {items.map(({ ref, candidate: { spec, source, componentId } }) => {
                    const result = results.get(ref)
                    return <section key={ref} className="rounded-lg border p-3 text-label">
                        <label className="flex items-center gap-2 font-medium">
                            <input type="checkbox" disabled={!!busy} checked={checked.has(ref)} onChange={event => {
                                const next = new Set(checked)
                                if (event.target.checked) next.add(ref)
                                else next.delete(ref)
                                setChecked(next)
                            }} />
                            {componentId} · {spec.target}
                        </label>
                        <p className="mt-1 text-muted-foreground">{({ value: "单个值", row: "同一行", page: "当前结果" })[spec.scope]} ·
                            输入 {(spec.fields ?? (spec.scope === "value" ? [spec.target] : ["当前授权投影"])).join("、")}</p>
                        <details><summary>查看脚本</summary><pre className="overflow-auto whitespace-pre-wrap">{source}</pre></details>
                        {typeof result === "string" ? <p role="alert">{result}</p> : result &&
                            <ol className="mt-2 max-h-36 overflow-y-auto bg-muted p-2">
                                {result.trial.values.map((v,i) => <li key={i} className="whitespace-pre-wrap wrap-anywhere">{displayText(v)}</li>)}
                            </ol>}
                    </section>
                })}
            </div>
            {error && <p role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
                <Button variant="outline" disabled={busy === "save"} onClick={() => host.dismiss?.()}>取消</Button>
                <Button disabled={!!busy || !selected.length || host.locked} onClick={() => void (ready ? confirm() : preview())}>
                    {busy === "save" ? "保存中…" : busy === "trial" ? "试运行中…" :
                        (ready ? "确认启用 " : "试运行 ") + selected.length + " 项"}
                </Button>
            </div>
        </DialogContent>
    </Dialog>
}
