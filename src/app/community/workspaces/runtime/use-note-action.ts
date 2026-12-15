import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { notePrepareSchema, type ActionStatus, type NotePrepare, type NotePreview } from "@shared/schemas/note-action"
import { createClientId } from "@/lib/client-id"
import { ApiError } from "@/services/api/http"
import { prepareNote, readNoteStatus, submitNote, type NoteTarget } from "@/services/api/note-action"
import { workspaceResultsKey } from "../../queries"
import { clearExecution, restoreExecution } from "./pending-execution"

type Draft = Pick<NotePrepare, "key" | "note">
type View =
    | { step: "idle"; message?: string }
    | { step: "input"; draft: Draft; error?: string }
    | { step: "review"; input: NotePrepare; preview: NotePreview }
    | { step: "checking" | "unknown"; executionId: string; draft?: Draft; denied?: boolean }
    | { step: "blocked" }

function failure(error: unknown) {
    if (error instanceof ApiError) {
        if (error.status === 400) return "请检查新备注是否有效，并确认它与原备注不同。"
        if (error.status === 403) return "当前无权修改或核对这条记录，请联系管理员。"
        if (error.code === "action_pending") return "这条记录有未完成的修改，请先核对上次执行结果。"
        if (error.status === 409) return "工作台或记录已变化，请刷新后重新核对。"
        if (error.status === 0) return "网络连接失败。请在恢复连接后重新核对。"
    }
    return "暂时无法核对修改，请稍后重试。"
}

const expired = "确认已过期，请重新核对。"

// One form per saved table. Only its explicit confirmation event can dispatch a write.
export function useNoteAction(target: NoteTarget, onUpdated: () => void) {
    const client = useQueryClient()
    const storageKey = `shuriva:note:${target.workspaceId}:${target.revision}:${target.actionId}`
    const [view, setView] = useState<View>(() => restoreExecution(storageKey, "checking"))
    const [busy, setBusy] = useState(false)
    const running = useRef(false)
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const expiresAt = view.step === "review" && !busy ? view.preview.expiresAt : undefined
    useEffect(() => {
        if (!expiresAt) return
        const timer = window.setTimeout(() => {
            setView((current) => current.step === "review" ? { step: "input", draft: current.input, error: expired } : current)
        }, expiresAt - Date.now())
        return () => window.clearTimeout(timer)
    }, [expiresAt])

    function settle({ state, executionId }: ActionStatus, draft?: Draft) {
        if (state === "unknown" || state === "dispatching" || state === "prepared") {
            setView({ step: "unknown", executionId, draft })
            return
        }
        clearExecution(storageKey, executionId)
        if (state === "succeeded") {
            setView({ step: "idle", message: "客服备注已更新。" })
            onUpdated()
            void client.resetQueries({ queryKey: workspaceResultsKey(target.datasourceId) })
            return
        }
        const message = state === "expired" ? expired : state === "cancelled" ? "已取消修改。" : "修改失败，请重新核对记录后再试。"
        setView(draft ? { step: "input", draft, error: message } : { step: "idle", message })
    }

    const receive = useEffectEvent((status: ActionStatus, draft?: Draft) => settle(status, draft))
    useEffect(() => {
        if (view.step !== "checking") return
        const controller = new AbortController()
        const { executionId, draft } = view
        void readNoteStatus(executionId, controller.signal).then(
            (status) => { if (!controller.signal.aborted) receive(status, draft) },
            (error: unknown) => {
                if (controller.signal.aborted) return
                const denied = error instanceof ApiError && (error.status === 403 || error.status === 404)
                setView({ step: "unknown", executionId, draft: denied ? undefined : draft, denied })
            },
        )
        return () => controller.abort()
    }, [view])

    async function prepare() {
        if (view.step !== "input" || running.current) return
        const parsed = notePrepareSchema.safeParse({ ...view.draft, revision: target.revision, idempotencyKey: createClientId() })
        if (!parsed.success) {
            setView({ ...view, error: "请输入 1 至 500 个有效字符，备注不能全为空白。" })
            return
        }
        running.current = true
        setBusy(true)
        try {
            const preview = await prepareNote(target, parsed.data)
            setView({ step: "review", input: parsed.data, preview })
        } catch (error) {
            setView({ ...view, error: failure(error) })
        } finally {
            running.current = false
            setBusy(false)
        }
    }

    async function finish(intent: "execute" | "cancel" | "edit") {
        if (view.step !== "review" || running.current) return
        const { input, preview } = view
        const { executionId } = preview
        const draft = { key: input.key, note: input.note }
        if (intent === "execute") {
            if (Date.now() >= preview.expiresAt) return setView({ step: "input", draft, error: expired })
            try {
                sessionStorage.setItem(storageKey, executionId)
            } catch {
                return setView({ step: "input", draft, error: "浏览器无法保存执行编号，未提交修改。请允许会话存储后重试。" })
            }
        }
        running.current = true
        setBusy(true)
        try {
            const status = await submitNote(target, input, preview, intent === "execute" ? "execute" : "cancel")
            if (!mounted.current) return
            if (intent === "edit" && status.state === "cancelled") setView({ step: "input", draft })
            else settle(status, intent === "cancel" ? undefined : draft)
        } catch {
            if (intent !== "execute") {
                setView(intent === "edit" ? { step: "input", draft } : { step: "idle", message: "已关闭预检，未提交修改。" })
            } else {
                // Reauthorization can fail after commit. Even a 403 cannot prove that nothing was written.
                setView({ step: "checking", executionId, draft })
            }
        } finally {
            running.current = false
            setBusy(false)
        }
    }

    return { view, setView, busy, prepare, finish }
}
