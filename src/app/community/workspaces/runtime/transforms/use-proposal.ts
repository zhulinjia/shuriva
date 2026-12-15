import { useLayoutEffect, useRef, useState } from "react"
import type { TransformProposal } from "@shared/schemas/transform-access"
import { cancelProposal, repairProposal } from "@/services/api/transforms"
import { watchRuntime } from "./runtime"
import { checkSyntax, ScriptCheckError } from "./trial"

type Pending = { scope: string; value: TransformProposal; checking: boolean; note?: string }

// Keep executable text out of chat messages, saved instructions, query caches
// and ordinary edits. Only this no-data check may request a model correction.
export function useTransformProposal(scope: string) {
    const [pending, setPending] = useState<Pending>()
    const live = useRef<{ ref: string; controller: AbortController } | undefined>(undefined)
    const current = pending?.scope === scope ? pending : undefined
    if (pending && !current) setPending(undefined)
    function release() {
        const previous = live.current
        live.current = undefined
        if (!previous) return
        previous.controller.abort()
        void cancelProposal(previous.ref)
    }
    function dismiss() {
        release()
        setPending(undefined)
    }
    useLayoutEffect(() => release, [scope])
    useLayoutEffect(() => {
        if (current) return watchRuntime(dismiss)
    }, [current])
    async function offer(value: TransformProposal, repairFailed: () => void) {
        release()
        const controller = new AbortController()
        const { signal } = controller
        const operation = { ref: value.ref, controller }
        live.current = operation
        setPending({ scope, value, checking: true })
        let note
        let repairing = false
        try {
            try {
                await checkSyntax(value.candidate, signal)
            } catch (error) {
                if (!(error instanceof ScriptCheckError) || signal.aborted) throw error
                repairing = true
                const next = await repairProposal(value.ref, error.code, signal)
                if (signal.aborted) return
                if (next.candidate.componentId !== value.candidate.componentId ||
                    JSON.stringify(next.candidate.spec) !== JSON.stringify(value.candidate.spec)) throw new Error()
                operation.ref = next.ref
                value = next
                repairing = false
                await checkSyntax(next.candidate, signal)
                note = error.code === "syntax_invalid" ? "助手已修正语法，请核对后试运行。" : "助手已修正函数入口，请核对后试运行。"
            }
            note ??= "语法检查通过，尚未读取数据。"
        } catch (error) {
            // Even a lost repair response can mean that the server retired the old ref.
            if (signal.aborted) return
            if (repairing) {
                dismiss()
                repairFailed()
                return
            }
            note = "未通过自动检查。" + (error instanceof ScriptCheckError ? error.message : "请检查脚本后手动试运行。")
        }
        if (!signal.aborted) setPending({ scope, value, checking: false, note })
    }
    return { current, offer, dismiss }
}
