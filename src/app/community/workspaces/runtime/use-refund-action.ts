import { useEffect, useRef, useState } from "react"
import type { RefundPreview, RefundRequest, RefundStatus } from "@shared/schemas/workflow"
import { createClientId } from "@/lib/client-id"
import { ApiError } from "@/services/api/http"
import { prepareRefund, readRefundStatus, submitRefund, type WorkflowTarget } from "@/services/api/workflow"
import { clearExecution, restoreExecution } from "./pending-execution"

type View =
    | { step: "idle"; message?: string; error?: string }
    | { step: "preparing"; key: number }
    | { step: "review" | "submitting"; input: RefundRequest; preview: RefundPreview }
    | { step: "checking" | "unknown"; executionId: string; denied?: boolean }
    | { step: "blocked" }

const expired = "确认已过期，请重新核对退款申请。"

function failure(error: unknown) {
    if (error instanceof ApiError) {
        if (error.status === 403) return "当前无权申请退款，请联系管理员。"
        if (error.status === 409) return "记录已变化或已有关联申请，请刷新并核对。"
        if (error.status === 0) return "网络连接失败，恢复后请重新核对。"
    }
    return "暂时无法核对退款申请，请稍后重试。"
}

function refundOutcome(storageKey: string, { state, executionId }: RefundStatus): View {
    if (state === "prepared" || state === "dispatching" || state === "unknown") {
        return { step: "unknown", executionId }
    }
    clearExecution(storageKey, executionId)
    if (state === "accepted") {
        return { step: "idle", message: `沙箱已受理退款申请，未发生真实退款。执行编号 ${executionId}` }
    }
    if (state === "not_sent") return { step: "idle", error: "申请未发出，请检查沙箱连接和权限后重试。" }
    return { step: "idle", error: state === "expired" ? expired : "沙箱已拒绝退款申请，请核对该记录。" }
}

function useRefundView(storageKey: string) {
    const [view, setView] = useState<View>(() => restoreExecution(storageKey, "unknown"))
    const expiresAt = view.step === "review" ? view.preview.expiresAt : undefined
    useEffect(() => {
        if (!expiresAt) return
        const timer = window.setTimeout(() => {
            setView((current) => current.step === "review" ? { step: "idle", error: expired } : current)
        }, expiresAt - Date.now())
        return () => window.clearTimeout(timer)
    }, [expiresAt])
    return [view, setView] as const
}

export function useRefundAction(target: WorkflowTarget & { keyField: string }, revision: number, params: RefundRequest["params"], ready: boolean) {
    const storageKey = `shuriva:refund:${target.workspaceId}:${revision}:${target.actionId}`
    const [view, setView] = useRefundView(storageKey)
    const running = useRef<AbortController | null>(null)
    useEffect(() => () => running.current?.abort(), [])

    // Changing pages invalidates an outstanding preview, never a submitted execution.
    if (!ready && (view.step === "preparing" || view.step === "review")) setView({ step: "idle" })
    useEffect(() => {
        if (ready || view.step !== "idle") return
        running.current?.abort()
        running.current = null
    }, [ready, view.step])

    async function prepare(key: number) {
        if (!ready || view.step !== "idle" || running.current) return
        const controller = new AbortController()
        running.current = controller
        setView({ step: "preparing", key })
        try {
            const input = { revision, params, key, idempotencyKey: createClientId() }
            const preview = await prepareRefund(target, input, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
            if (!controller.signal.aborted) setView({ step: "review", preview, input })
        } catch (error) {
            if (!controller.signal.aborted) setView({ step: "idle", error: failure(error) })
        } finally {
            if (running.current === controller) running.current = null
        }
    }

    async function receive(executionId: string, request: (signal: AbortSignal) => Promise<RefundStatus>) {
        const controller = new AbortController()
        running.current = controller
        try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
            const status = await request(signal)
            if (!controller.signal.aborted) setView(refundOutcome(storageKey, status))
        } catch (error) {
            const denied = error instanceof ApiError && (error.status === 403 || error.status === 404)
            setView({ step: "unknown", executionId, denied })
        } finally {
            running.current = null
        }
    }

    function submit() {
        if (!ready || view.step !== "review" || running.current) return
        const { input, preview } = view
        if (Date.now() >= preview.expiresAt) return setView({ step: "idle", error: expired })
        try {
            sessionStorage.setItem(storageKey, preview.executionId)
        } catch {
            return setView({ step: "blocked" })
        }
        setView({ ...view, step: "submitting" })
        void receive(preview.executionId, (signal) => submitRefund(target, input, preview, signal))
    }

    // A lost execute response can only be resolved by checking the original ID.
    function check() {
        if (view.step !== "unknown" || running.current) return
        const { executionId } = view
        setView({ step: "checking", executionId })
        void receive(executionId, (signal) => readRefundStatus(executionId, signal))
    }

    function cancel() {
        if (view.step === "review" && !running.current) setView({ step: "idle" })
    }
    return { view, prepare, submit, check, cancel }
}
