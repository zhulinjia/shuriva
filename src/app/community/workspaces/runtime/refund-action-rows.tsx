import { useRef, type ReactNode } from "react"
import type { WorkflowBinding } from "@shared/schemas/action-binding"
import type { refundOperation } from "@shared/action-operations"
import type { RefundRequest } from "@shared/schemas/workflow"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { WorkflowTarget } from "@/services/api/workflow"
import { useRefundAction } from "./use-refund-action"
import type { QueryContext } from "./use-workspace-component"

type RenderRows = (button?: (row: WorkspaceQueryRow) => ReactNode) => ReactNode

export function RefundActionRows({ binding, context, query, params, keyTransformed, enabledActionIds, ready, children }: {
    binding?: Extract<WorkflowBinding, { operation: typeof refundOperation.id }>
    context: QueryContext
    query: WorkspaceQuery
    keyTransformed: boolean
    params: RefundRequest["params"]
    ready: boolean
    enabledActionIds?: string[]
    children: RenderRows
}) {
    if (!binding) return children()
    if (!enabledActionIds?.includes(binding.id) || context.scope.kind !== "saved") {
        return (
            <>
                <p className="px-4 py-2 text-caption text-muted-foreground">
                    {enabledActionIds ? "当前未开放退款申请（沙箱），仍可查看表格。"
                        : "预览期间不可申请退款，请等工作台保存完成后再在沙箱中操作。"}
                </p>
                {children(() => <Button type="button" variant="outline" size="sm" disabled>申请退款（沙箱）</Button>)}
            </>
        )
    }
    const { id, revision } = context.scope.version
    const target = { workspaceId: id, actionId: binding.id, keyField: binding.keyField, query }
    return (
        <SavedRefundRows key={JSON.stringify([id, revision, binding.id])} target={target} keyTransformed={keyTransformed}
            revision={revision} params={params} ready={ready}>
            {children}
        </SavedRefundRows>
    )
}

function SavedRefundRows({ target, keyTransformed, revision, params, ready, children }: {
    target: WorkflowTarget & { keyField: string }
    keyTransformed: boolean
    revision: number
    params: RefundRequest["params"]
    ready: boolean
    children: RenderRows
}) {
    const { view, prepare, submit, check, cancel } = useRefundAction(target, revision, params, ready)
    const trigger = useRef<HTMLButtonElement>(null)
    const heading = useRef<HTMLHeadingElement>(null)
    const preview = (ready && view.step === "review") || view.step === "submitting" ? view.preview : undefined
    const busy = view.step === "submitting"
    return (
        <>
            <RefundStatus view={view} onCheck={check} />
            {children((row) => {
                const key = row[target.keyField]
                if (typeof key !== "number" || !Number.isSafeInteger(key) || key <= 0) return <span>退款记录标识不可用</span>
                return (
                    <Button type="button" size="sm" variant="outline" aria-haspopup="dialog"
                        aria-label={keyTransformed ? "申请退款（沙箱）" : `申请退款（沙箱）：${key}`}
                        disabled={!ready || (view.step !== "idle" && view.step !== "review")}
                        onClick={(event) => {
                            trigger.current = event.currentTarget
                            void prepare(key)
                        }}>
                        {view.step === "preparing" && view.key === key ? "正在核对…" : "申请退款（沙箱）"}
                    </Button>
                )
            })}
            <Dialog open={!!preview} onOpenChange={(open) => { if (!open) cancel() }}>
                <DialogContent initialFocus={heading} finalFocus={trigger} showCloseButton={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
                    {preview && (
                        <>
                            <DialogHeader>
                                <DialogTitle ref={heading} tabIndex={-1}>确认{preview.actionName}</DialogTitle>
                                <DialogDescription>仅向测试沙箱提交一条退款申请。受理后不会发生真实退款。</DialogDescription>
                            </DialogHeader>
                            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 wrap-anywhere [&>dt]:text-muted-foreground">
                                <dt>数据源</dt>
                                <dd>{preview.sourceName}<span className="block text-xs text-muted-foreground">{preview.sourceId}</span></dd>
                                <dt>目标记录</dt>
                                <dd>{preview.table} · {preview.keyField} = {preview.key}</dd>
                            </dl>
                            <DialogFooter>
                                <Button variant="outline" disabled={busy} onClick={cancel}>取消</Button>
                                <Button disabled={busy} onClick={(event) => {
                                    if (event.detail < 2) submit()
                                }}>{busy ? "正在提交…" : "确认提交申请"}</Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </>
    )
}

function RefundStatus({ view, onCheck }: { view: ReturnType<typeof useRefundAction>["view"]; onCheck: () => void }) {
    if (view.step === "unknown") {
        return (
            <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 text-label wrap-anywhere">
                <span>{view.denied ? "暂时无法核对退款申请，请刷新工作台或联系管理员。"
                    : `沙箱退款申请结果待核对。请勿重复提交。执行编号 ${view.executionId}`}</span>
                <Button size="sm" variant="outline" onClick={onCheck}>查询退款申请状态</Button>
            </div>
        )
    }
    const error = view.step === "blocked" ? "无法保存或读取执行编号，已暂停退款申请。请检查浏览器会话存储。"
        : view.step === "idle" ? view.error : undefined
    if (error) return <p role="alert" className="px-4 py-2 text-label text-destructive">{error}</p>
    const message = view.step === "idle" ? view.message : view.step === "checking" ? "正在核对退款申请状态…" : undefined
    return message && <p role="status" className="px-4 py-2 text-label wrap-anywhere">{message}</p>
}
