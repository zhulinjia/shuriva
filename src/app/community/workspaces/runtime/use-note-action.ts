import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { notePrepareSchema, type ActionStatus, type NotePrepare, type NotePreview } from "@shared/schemas/note-action"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { includesRows, type ActionPage } from "./action-page"
import { createClientId } from "@/lib/client-id"
import { ApiError } from "@/services/api/http"
import { prepareNote, readNoteStatus, submitNote, type NoteTarget } from "@/services/api/note-action"
import { resetWorkspaceResults } from "../../queries"
import { clearExecution, restoreExecution } from "./pending-execution"

type Draft = Pick<NotePrepare, "key" | "note"> & { pageId: string; row: WorkspaceQueryRow }
type View =
    | { step: "idle"; message?: string }
    | { step: "input"; draft: Draft; error?: string }
    | { step: "review"; draft: Draft; input: NotePrepare; preview: NotePreview }
    | { step: "checking" | "unknown"; executionId: string; draft?: Draft; denied?: boolean }
    | { step: "submitting" | "blocked" }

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

function useNoteReview(target: NoteTarget, page: ActionPage, onUpdated: () => void) {
    const client = useQueryClient()
    const storageKey = `shuriva:note:${target.workspaceId}:${target.revision}:${target.actionId}`
    const [view, setView] = useState<View>(() => restoreExecution(storageKey, "checking"))
    const [busy, setBusy] = useState(false)

    if ("draft" in view && view.draft && !includesRows(page, view.draft.pageId, [view.draft.row], target.keyField)) {
        if (view.step === "input" || view.step === "review") setView({ step: "idle", message: "记录或查询已变化，请重新选择记录。" })
        else setView({ ...view, draft: undefined })
    }

    const expiresAt = view.step === "review" && !busy ? view.preview.expiresAt : undefined
    useEffect(() => {
        if (!expiresAt) return
        const timer = window.setTimeout(() => {
            setView((current) => current.step === "review" ? { step: "input", draft: current.draft, error: expired } : current)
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
            resetWorkspaceResults(client, target.datasourceId)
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

    return { view, setView, busy, setBusy, settle, storageKey }
}

// One form per saved table. Only its explicit confirmation event can dispatch a write.
export function useNoteAction(target: NoteTarget, page: ActionPage, onUpdated: () => void) {
    const running = useRef(false)
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const { view, setView, busy, setBusy, settle, storageKey } = useNoteReview(target, page, onUpdated)

    async function prepare() {
        if (!page?.ready || view.step !== "input" || running.current) return
        const { key, note } = view.draft
        const parsed = notePrepareSchema.safeParse({ key, note, revision: target.revision, idempotencyKey: createClientId() })
        if (!parsed.success) {
            setView({ ...view, error: "请输入 1 至 500 个有效字符，备注不能全为空白。" })
            return
        }
        running.current = true
        setBusy(true)
        try {
            const preview = await prepareNote(target, parsed.data)
            setView(current => current === view ? { step: "review", input: parsed.data, preview, draft: view.draft } : current)
        } catch (error) {
            setView(current => current === view ? { ...view, error: failure(error) } : current)
        } finally {
            running.current = false
            setBusy(false)
        }
    }

    async function finish(intent: "execute" | "cancel" | "edit") {
        if (view.step !== "review" || running.current || intent === "execute" && !page?.ready) return
        const { input, preview } = view
        const { executionId } = preview
        const { draft } = view
        if (intent === "execute") {
            if (Date.now() >= preview.expiresAt) return setView({ step: "input", draft, error: expired })
            try {
                sessionStorage.setItem(storageKey, executionId)
                setView({ step: "submitting" })
            } catch {
                return setView({ step: "input", draft, error: "浏览器无法保存执行编号，未提交修改。请允许会话存储后重试。" })
            }
        }
        running.current = true
        setBusy(true)
        try {
            const status = await submitNote(target, input, preview, intent === "execute" ? "execute" : "cancel")
            if (!mounted.current) return
            if (intent === "edit" && status.state === "cancelled") setView(current => current === view ? { step: "input", draft } : current)
            else settle(status, intent === "cancel" ? undefined : draft)
        } catch {
            if (intent !== "execute") {
                setView(current => current !== view ? current : intent === "edit" ? { step: "input", draft } : { step: "idle", message: "已关闭预检，未提交修改。" })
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
