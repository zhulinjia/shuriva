import { useState } from "react"
import { History, Redo2, Undo2 } from "lucide-react"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { Button } from "@/components/ui/button"
import type { OnWorkspaceRestored, useWorkspaceDraft } from "./use-workspace-draft"
import { WorkspaceVersionsDialog } from "./workspace-versions-dialog"

type Session = ReturnType<typeof useWorkspaceDraft>

export function WorkspaceHistoryControls({ session, sourceNames, disabled, onRestored }: {
    session: Session
    sourceNames: ReadonlyMap<string, string>
    disabled: boolean
    onRestored: OnWorkspaceRestored
}) {
    const { history, review } = session
    const [open, setOpen] = useState(false)
    const label = review && { undo: "撤销", redo: "重做", restore: "恢复" }[review.direction]
    return (
        <>
            <div className="flex shrink-0 items-center" role="group" aria-label="工作台修改历史">
                {(["undo", "redo"] as const).map((direction) => {
                    const Icon = direction === "undo" ? Undo2 : Redo2
                    const verb = direction === "undo" ? "撤销" : "重做"
                    return (
                        <Button
                            key={direction}
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="gap-1 @max-2xl:size-8 @max-2xl:px-0"
                            aria-label={verb}
                            title={history?.[direction] ? `${verb}上一步修改并自动保存` : `没有可${verb}的修改`}
                            disabled={disabled || !history?.[direction] || session.editingLocked}
                            onClick={() => session.moveHistory(direction, onRestored)}
                        >
                            <Icon aria-hidden="true" />
                            <span className="@max-2xl:hidden">{verb}</span>
                        </Button>
                    )
                })}
                <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="gap-1 @max-2xl:size-8 @max-2xl:px-0"
                    aria-label="版本历史"
                    aria-haspopup="dialog"
                    title="版本历史"
                    disabled={disabled || session.editingLocked}
                    onClick={() => setOpen(true)}
                >
                    <History aria-hidden="true" />
                    <span className="@max-2xl:hidden">版本历史</span>
                </Button>
            </div>
            {open && session.savedId && session.revision && (
                <WorkspaceVersionsDialog
                    id={session.savedId}
                    sourceNames={sourceNames}
                    revision={session.revision}
                    onClose={() => setOpen(false)}
                    onRefresh={() => {
                        setOpen(false)
                        session.readLatest(onRestored, true)
                    }}
                    onRestore={(revision, options) => {
                        setOpen(false)
                        session.restoreVersion(revision, onRestored, options)
                    }}
                />
            )}
            {review && (
                <ConfirmDialog
                    open
                    tone="primary"
                    title={`确认${label}绑定变更？`}
                    description={`${review.message}确认后自动保存，已执行的业务操作和业务记录不会改变。`}
                    confirmLabel={review.script ? "恢复配置并暂停脚本" : `确认${label}`}
                    onOpenChange={(open) => { if (!open) session.cancelReview() }}
                    onConfirm={() => session.confirmHistory(onRestored)}
                />
            )}
        </>
    )
}
