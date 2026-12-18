import { useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { LiveSourcePicker } from "../datasources/source-picker"
import { datasourceListQuery } from "../queries"
import type { AiProvidersState } from "@shared/schemas/ai-settings"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AiProviderSettings } from "../ai/settings/ai-provider-settings"
import { AddSourceForm } from "../datasources/add-source-form"
import { useReportPending } from "../use-report-dirty"

type Props = {
    setup: "source" | "model"
    providers?: AiProvidersState
    onPendingChange: (pending: boolean) => void
    onDirtyChange: (dirty: boolean) => void
    onClose: () => void
    onSourceAdded: () => void
}

export type SetupAction = "picker" | "source" | "model"

type SetupProps = Omit<Props, "setup" | "onSourceAdded"> & {
    initial: SetupAction
    continueTask?: string
    selectedIds: string[]
    onConfirm: (ids: string[]) => void
}

export function CreateSetupDialog({ initial, selectedIds, continueTask, onConfirm, ...props }: SetupProps) {
    const client = useQueryClient()
    const [action, setAction] = useState(initial)
    const [pendingIds, setPendingIds] = useState<string[] | null>(null)
    if (action === "picker") {
        return (
            <LiveSourcePicker
                continueTask={continueTask}
                selectedIds={pendingIds ?? selectedIds}
                onConfirm={onConfirm}
                onClose={props.onClose}
                onAdd={(ids) => {
                    setPendingIds(ids)
                    setAction("source")
                }}
            />
        )
    }

    return (
        <SetupForm
            {...props}
            setup={action}
            onClose={pendingIds ? () => setAction("picker") : props.onClose}
            onSourceAdded={async () => {
                // Remount the picker with a fresh directory, never reuse a pre-creation request.
                await client.cancelQueries({ queryKey: datasourceListQuery.queryKey })
                setAction("picker")
            }}
        />
    )
}

function SetupForm({ setup, providers, onDirtyChange, onPendingChange, onClose, onSourceAdded }: Props) {
    const [pending, setPending] = useState(false)
    const [imported, setImported] = useState(false)
    useReportPending(pending, onPendingChange)
    const requestClose = useRef<(() => void) | null>(null)
    function close() {
        if (pending) return
        if (requestClose.current) requestClose.current()
        else finishClose()
    }
    function finishClose() {
        if (imported) onSourceAdded()
        else onClose()
    }

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open) close()
            }}
        >
            <DialogContent
                showCloseButton={!pending}
                className={
                    setup === "model"
                        ? "max-h-[calc(100dvh-1.5rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 p-0 sm:max-w-2xl"
                        : "max-h-[calc(100dvh-1.5rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 p-0 sm:max-w-xl"
                }
            >
                {setup === "model" ? (
                    <>
                        <DialogHeader className="px-4 pt-4 pr-12 sm:px-5 sm:pt-5">
                            <DialogTitle className="font-semibold">配置生成模型</DialogTitle>
                            <DialogDescription className="sr-only">
                                返回后将保留当前需求、草稿和数据源选择。
                            </DialogDescription>
                        </DialogHeader>
                        {providers && (
                            <AiProviderSettings state={providers} onDirtyChange={onDirtyChange} onPendingChange={setPending} onReturn={close} />
                        )}
                    </>
                ) : (
                    <>
                        <DialogHeader className="border-b py-4 pr-12 pl-4 sm:pl-5">
                            <DialogTitle className="font-semibold">添加数据源</DialogTitle>
                            <DialogDescription className="sr-only">连接数据库、API 或导入文件，再选择本次工作台使用的数据源。</DialogDescription>
                            {imported && (
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                    <p role="status" className="text-xs text-muted-foreground">
                                        文件已导入，可继续填写数据库连接。
                                    </p>
                                    <Button type="button" size="sm" variant="outline" disabled={pending} onClick={close}>
                                        返回选择数据源
                                    </Button>
                                </div>
                            )}
                        </DialogHeader>
                        <AddSourceForm
                            dialogClose={{ request: requestClose, close: finishClose }}
                            inDialog
                            onDirtyChange={onDirtyChange}
                            onPendingChange={setPending}
                            onCreated={onSourceAdded}
                            onImported={(_source, _count, hasConnectionDraft) => {
                                if (hasConnectionDraft) setImported(true)
                                else onSourceAdded()
                            }}
                        />
                    </>
                )}
            </DialogContent>
        </Dialog>
    )
}
