import { useEffect, useRef, useState } from "react"
import { Download } from "lucide-react"
import type { ExportPreparation, ExportRequest } from "@shared/schemas/workflow"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { exportPageBytes } from "@shared/table-export-snapshot"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { createClientId } from "@/lib/client-id"
import { ApiError } from "@/services/api/http"
import { downloadExport, prepareExport, type WorkflowTarget } from "@/services/api/workflow"
import type { QueryContext } from "./use-workspace-component"
import { ExportReview } from "./export-review"
import { saveDownload } from "./save-download"

type ExportScope = {
    rows: readonly WorkspaceQueryRow[]
    selected: readonly number[]
    visibleFields: readonly string[]
}

type View =
    | { step: "idle"; message?: string; error?: string }
    | { step: "preparing" }
    | { step: "review" | "updating" | "downloading"; input: ExportRequest; preview: ExportPreparation; limitError?: boolean }

const expired = "导出确认或下载凭证已过期，请重新导出。"

function failure(error: unknown) {
    if (error instanceof ApiError) {
        if (error.code === "selection_context") return "导出选中行需要安全连接。请使用 HTTPS 或本机访问，也可清除选择后导出当前页。"
        if (error.code === "export_invalid_columns") return "导出字段已变化，请重新核对。"
        if (error.code === "export_unavailable") return "下载凭证已失效，请重新导出。"
        if (error.code === "export_pending") return "待处理的导出过多，请稍后重试。"
        if (error.code === "export_empty") return "当前页没有可导出的数据，请刷新表格。"
        if (error.code === "export_limit" || error.status === 413) return "当前页超过导出限制，请缩小查询范围。"
        if (error.status === 403) return "当前无权导出，请联系管理员。"
        if (error.status === 409) return "工作台或数据已变化，请刷新后重新核对。"
        if (error.status === 410) return expired
        if (error.status === 0) return "网络连接失败，恢复后请重新导出。"
    }
    return "未能下载 CSV 文件，请检查网络和数据源后重新导出。"
}

async function selectionFor(query: WorkspaceQuery, page?: ExportScope): Promise<ExportRequest["selection"]> {
    if (!page?.selected.length) return
    if (!globalThis.crypto?.subtle) throw new ApiError(400, "无法核对选中行。", "selection_context")
    const bytes = exportPageBytes(query.fields, page.rows)
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    const snapshot = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    return { snapshot, indices: [...page.selected].sort((left, right) => left - right) }
}

export function ExportPage({ actionId, context, query, params, enabledActionIds, ready, page }: {
    actionId: string
    context: QueryContext
    query: WorkspaceQuery
    params: NonNullable<ExportRequest["params"]>
    enabledActionIds?: string[]
    ready: boolean
    page?: ExportScope
}) {
    if (context.scope.kind !== "saved" || !enabledActionIds?.includes(actionId) || !ready) {
        return (
            <>
                <span className="text-caption text-muted-foreground">
                    {!enabledActionIds ? "预览期间不可导出，请等工作台保存完成后再操作。"
                        : !enabledActionIds.includes(actionId) ? "当前未开放导出。" : "读到本页数据后可导出。"}
                </span>
                <Button size="sm" variant="outline" disabled>导出当前页</Button>
            </>
        )
    }
    const { id, revision } = context.scope.version
    return (
        <ExportButton
            key={JSON.stringify([id, revision, actionId, params, page?.selected, page?.visibleFields])}
            target={{ workspaceId: id, actionId, query }}
            revision={revision}
            params={params}
            page={page}
        />
    )
}

type ExportButtonProps = {
    target: WorkflowTarget
    revision: number
    params: NonNullable<ExportRequest["params"]>
    page?: ExportScope
}

function useExportReview({ target, revision, params, page }: ExportButtonProps) {
    const [view, setView] = useState<View>({ step: "idle" })
    const running = useRef<AbortController | null>(null)
    useEffect(() => () => running.current?.abort(), [])
    const expiresAt = view.step === "review" && "confirmation" in view.preview && !view.limitError ? view.preview.expiresAt : undefined
    useEffect(() => {
        if (!expiresAt) return
        const timer = window.setTimeout(() => {
            setView((current) => current.step === "review" ? { step: "idle", error: expired } : current)
        }, expiresAt - Date.now())
        return () => window.clearTimeout(timer)
    }, [expiresAt])

    async function prepare(columns?: string[]) {
        if ((view.step !== "idle" && view.step !== "review") || running.current) return
        const controller = new AbortController()
        running.current = controller
        setView(view.step === "review" ? { ...view, step: "updating" } : { step: "preparing" })
        try {
            const selection = view.step === "review" ? view.input.selection : await selectionFor(target.query, page)
            controller.signal.throwIfAborted()
            const input = { revision, params, idempotencyKey: createClientId(), selection, columns }
            const preview = await prepareExport(target, input, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
            if ((selection && preview.rowCount !== selection.indices.length) ||
                (columns && (columns.length !== preview.columns.length || columns.some((name, i) => name !== preview.columns[i])))) {
                throw new ApiError(409, "导出范围与请求不符。")
            }
            setView({ step: "review", input, preview })
        } catch (error) {
            if (view.step === "review" && error instanceof ApiError && error.code === "export_limit") {
                setView({ ...view, limitError: true })
                return
            }
            setView({ step: "idle", error: failure(error) })
        } finally {
            running.current = null
        }
    }

    async function confirm() {
        if (view.step !== "review" || running.current || view.limitError || !("confirmation" in view.preview)) return
        if (view.preview.expiresAt <= Date.now()) return setView({ step: "idle", error: expired })
        const controller = new AbortController()
        running.current = controller
        setView({ ...view, step: "downloading" })
        try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
            const csv = await downloadExport(target, view.input, view.preview, signal)
            signal.throwIfAborted()
            saveDownload(csv, "shuriva-page.csv")
            setView({ step: "idle", message: "已发起 CSV 下载。" })
        } catch (error) {
            setView({ step: "idle", error: failure(error) })
        } finally {
            running.current = null
        }
    }

    function close() {
        if (view.step === "review" && !running.current) setView({ step: "idle" })
    }
    return { view, prepare, confirm, close }
}

function ExportButton(props: ExportButtonProps) {
    const { page, params, target } = props
    const { view, prepare, confirm, close } = useExportReview(props)
    const trigger = useRef<HTMLButtonElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const selected = page?.selected.length
    const review = "preview" in view ? view : undefined
    return (
        <>
            {view.step === "idle" && view.error && <span role="alert" className="text-caption text-destructive">{view.error}</span>}
            {view.step === "idle" && view.message && <span role="status" className="text-caption text-muted-foreground">{view.message}</span>}
            <Button ref={trigger} type="button" size="sm" variant="outline" aria-haspopup="dialog"
                disabled={view.step !== "idle"} onClick={() => void prepare()}>
                <Download aria-hidden />
                {view.step === "preparing" ? "正在核对…" : selected ? `导出选中行（${selected}）` : "导出当前页"}
            </Button>
            <Dialog open={!!review} onOpenChange={(open) => { if (!open) close() }}>
                <DialogContent initialFocus={heading} finalFocus={trigger} showCloseButton={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
                    {review && (
                        <ExportReview
                            heading={heading} preview={review.preview} step={review.step} indices={review.input.selection?.indices}
                            offset={params.offset ?? target.query.offset} visible={page?.visibleFields} limitError={review.limitError}
                            onClose={close} onPrepare={prepare} onDownload={confirm}
                        />
                    )}
                </DialogContent>
            </Dialog>
        </>
    )
}
