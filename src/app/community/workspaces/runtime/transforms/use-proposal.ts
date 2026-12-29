import { useLayoutEffect, useRef, useState } from "react"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { cancelProposal, repairProposal } from "@/services/api/transforms"
import { watchRuntime } from "./runtime"
import { checkExample, checkSyntax, ScriptCheckError } from "./trial"

type Pending = { scope: string; value: TransformProposal; checking: boolean; note?: string }

// Keep executable text out of chat messages, saved instructions, query caches
// and ordinary edits. Only this no-data check may request a model correction.
export function useTransformProposal(scope: string) {
    const [pending, setPending] = useState<Pending>()
    const live = useRef<{ refs: Set<string>; controller: AbortController } | undefined>(undefined)
    const current = pending?.scope === scope ? pending : undefined
    if (pending && !current) setPending(undefined)
    function release() {
        const previous = live.current
        live.current = undefined
        if (!previous) return
        previous.controller.abort()
        for (const ref of previous.refs) void cancelProposal(ref)
    }
    function dismiss() {
        release()
        setPending(undefined)
    }
    useLayoutEffect(() => release, [scope])
    useLayoutEffect(() => {
        if (current) return watchRuntime(dismiss)
    }, [current])
    async function offer(value: TransformProposal, repairFailed: (cause: string) => void) {
        release()
        const controller = new AbortController()
        const { signal } = controller
        const operation = { refs: new Set([value.ref, ...value.additional?.map(item => item.ref) ?? []]), controller }
        live.current = operation
        setPending({ scope, value, checking: true })
        let note
        let repairing = false
        let cause = ""
        try {
            const items = [{ ref: value.ref, candidate: value.candidate, example: value.example }, ...value.additional ?? []]
            for (const [index, item] of items.entries()) {
                try {
                    await checkSyntax(item.candidate, signal)
                    if (item.example) await checkExample(item.candidate, item.example, signal)
                } catch (error) {
                    if (!(error instanceof ScriptCheckError) || signal.aborted) throw error
                    cause = error.message
                    repairing = true
                    const next = await repairProposal(item.ref, error.code, signal)
                    if (signal.aborted) return
                    if (next.additional || next.candidate.componentId !== item.candidate.componentId ||
                        JSON.stringify(next.candidate.spec) !== JSON.stringify(item.candidate.spec)) throw new Error()
                    operation.refs.delete(item.ref)
                    operation.refs.add(next.ref)
                    items[index] = next
                    value = { ...items[0]!, ...(items.length > 1 && { additional: items.slice(1) }) }
                    repairing = false
                    await checkSyntax(next.candidate, signal)
                    if (next.example) await checkExample(next.candidate, next.example, signal)
                    note = error.code === "syntax_invalid" ? "助手已修正语法，请核对后试运行。"
                        : item.example ? "助手已修正脚本，请核对后试运行。" : "助手已修正函数入口，请核对后试运行。"
                }
            }
            note ??= items.some(item => item.example) ? "脚本及所附模拟输入检查通过，尚未读取业务数据。" : "语法检查通过，尚未读取数据。"
        } catch (error) {
            // Even a lost repair response can mean that the server retired the old ref.
            if (signal.aborted) return
            if (repairing) {
                dismiss()
                repairFailed(cause)
                return
            }
            note = "未通过自动检查。" + (error instanceof ScriptCheckError ? error.message : "请检查脚本后手动试运行。")
        }
        if (!signal.aborted) setPending({ scope, value, checking: false, note })
    }
    return { current, offer, dismiss }
}
