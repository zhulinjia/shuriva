import { useLayoutEffect, useRef, type ReactNode } from "react"
import type { NoteBinding, NotePreview } from "@shared/schemas/note-action"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import type { NoteTarget } from "@/services/api/note-action"
import type { QueryContext } from "./use-workspace-component"
import type { ActionPage } from "./action-page"
import { useNoteAction } from "./use-note-action"

type RenderRows = (button?: (row: WorkspaceQueryRow) => ReactNode) => ReactNode

export function NoteActionRows({ binding, context, table, page, keyTransformed, enabledActionIds, onUpdated, children }: {
    binding?: NoteBinding
    page: ActionPage
    context: QueryContext
    table: string
    keyTransformed: boolean
    enabledActionIds?: string[]
    onUpdated(): void
    children: RenderRows
}) {
    if (!binding) return children()
    if (!enabledActionIds?.includes(binding.id) || context.scope.kind !== "saved") {
        return (
            <>
                <p className="px-4 py-2 text-caption text-muted-foreground">
                    {enabledActionIds ? "当前未开放客服备注修改，仍可查看表格。" : "预览期间不可修改客服备注。请确认工作台已保存，收起 AI 后再操作。"}
                </p>
                {children(() => <Button type="button" variant="outline" size="sm" disabled>修改客服备注</Button>)}
            </>
        )
    }
    const { id, revision } = context.scope.version
    const target = { workspaceId: id, revision, datasourceId: context.datasourceId, table, actionId: binding.id, keyField: binding.keyField }
    return <SavedNoteRows key={`${id}:${revision}:${binding.id}`} target={target} page={page} keyTransformed={keyTransformed}
        onUpdated={onUpdated}>{children}</SavedNoteRows>
}

function SavedNoteRows({ target, page, keyTransformed, onUpdated, children }: {
    target: NoteTarget; page: ActionPage; keyTransformed: boolean; onUpdated(): void; children: RenderRows
}) {
    const action = useNoteAction(target, page, onUpdated)
    const { view, setView, busy } = action
    const trigger = useRef<HTMLButtonElement>(null)
    const input = useRef<HTMLTextAreaElement>(null)
    useLayoutEffect(() => {
        if (view.step === "input" && !busy) input.current?.focus()
    }, [view.step, busy])
    const active = view.step === "input" || view.step === "review"
    function close() {
        if (busy) return
        if (view.step === "review") void action.finish("cancel")
        else setView({ step: "idle" })
    }
    return (
        <>
            <NoteStatus action={action} />
            {children((row) => {
                const key = row[target.keyField]
                if (typeof key !== "number" || !Number.isSafeInteger(key)) return <span>记录标识不可用</span>
                return (
                    <Button type="button" size="sm" variant="outline" aria-haspopup="dialog"
                        aria-label={keyTransformed ? "修改客服备注" : `修改客服备注：${key}`}
                        disabled={!page?.ready || busy || view.step !== "idle" && !active}
                        onClick={(event) => {
                            if (!page?.ready) return
                            trigger.current = event.currentTarget
                            setView({ step: "input", draft: { key, note: "", row, pageId: page.id } })
                        }}>
                        修改客服备注
                    </Button>
                )
            })}
            <Dialog open={active} onOpenChange={(open) => { if (!open) close() }}>
                <DialogContent initialFocus={input} finalFocus={trigger} showCloseButton={false} className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
                    {view.step === "input" && (
                        <>
                            <DialogHeader>
                                <DialogTitle>修改客服备注</DialogTitle>
                                <DialogDescription className="wrap-anywhere">
                                    {target.table} · {target.keyField} = {view.draft.key}。下一步将读取当前备注，确认后才会写入。
                                </DialogDescription>
                            </DialogHeader>
                            <label className="grid gap-2">
                                新备注
                                <Textarea ref={input} value={view.draft.note} autoComplete="off" disabled={busy}
                                    className="max-h-48 min-h-28 resize-y"
                                    onChange={(event) => setView({ step: "input", draft: { ...view.draft, note: event.target.value } })} />
                            </label>
                            {view.error && <p role="alert" className="text-destructive">{view.error}</p>}
                            <DialogFooter>
                                <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
                                <Button disabled={busy || !page?.ready} onClick={() => void action.prepare()}>{busy ? "正在预检…" : "核对修改"}</Button>
                            </DialogFooter>
                        </>
                    )}
                    {view.step === "review" && (
                        <>
                            <NoteDifference preview={view.preview} />
                            <DialogFooter>
                                <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
                                <Button variant="outline" disabled={busy} onClick={() => void action.finish("edit")}>返回修改</Button>
                                <Button disabled={busy || !page?.ready} onClick={(event) => {
                                    if (event.detail < 2) void action.finish("execute")
                                }}>{busy ? "正在处理…" : "确认修改 1 条"}</Button>
                            </DialogFooter>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </>
    )
}

function NoteDifference({ preview }: { preview: NotePreview }) {
    const heading = useRef<HTMLHeadingElement>(null)
    useLayoutEffect(() => { heading.current?.focus() }, [])
    return (
        <>
            <DialogHeader>
                <DialogTitle ref={heading} tabIndex={-1}>确认{preview.actionName}</DialogTitle>
                <DialogDescription>将修改 {preview.affected} 条记录。请核对写入目标和备注内容。</DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 wrap-anywhere [&>dt]:text-muted-foreground">
                <dt>数据源</dt>
                <dd>{preview.sourceName}<span className="block text-xs text-muted-foreground">{preview.sourceId}</span></dd>
                <dt>目标记录</dt>
                <dd>{preview.table} · {preview.keyField} = {preview.key}</dd>
                <dt>写入字段</dt>
                <dd>{preview.field}</dd>
                <dt>原备注</dt>
                <dd className="whitespace-pre-wrap">{preview.before === null ? "（空值）" : preview.before || "（空字符串）"}</dd>
                <dt>新备注</dt>
                <dd className="font-medium whitespace-pre-wrap">{preview.after}</dd>
            </dl>
        </>
    )
}

function NoteStatus({ action: { view, setView } }: { action: ReturnType<typeof useNoteAction> }) {
    if (view.step === "unknown") {
        return (
            <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 text-label wrap-anywhere">
                <span>{view.denied ? "暂时无法核对操作，请刷新工作台。如仍无法核对，请联系管理员。" : `结果待核对。请勿重复提交。执行编号 ${view.executionId}`}</span>
                <Button size="sm" variant="outline" onClick={() => setView({ ...view, step: "checking" })}>查询状态</Button>
            </div>
        )
    }
    const message = view.step === "idle" ? view.message : view.step === "submitting" ? "正在提交备注…" : view.step === "checking" ? "正在核对执行状态…"
        : view.step === "blocked" ? "无法读取执行编号，已暂停备注修改。请检查浏览器会话存储。" : undefined
    return message && <p role="status" className="px-4 py-2 text-label">{message}</p>
}
