import { DraftLogContext, type DraftLog } from "./draft-log"
import { createClientId } from "@/lib/client-id"
import { BlockIssue, useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import { hiddenComponentIds } from "./component-management"
import { lazy, Suspense, useState } from "react"
import type { ComponentProps } from "react"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { requiresDraftReview } from "@shared/schemas/task-progress"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useReportPending } from "../use-report-dirty"
import { useWorkspaceDraft } from "./use-workspace-draft"
import type { AssistantReply } from "./use-assistant-turn"
import { AssistantNotices } from "./assistant-recovery"
import { TaskSummary } from "./task-progress"
import { LiveWorkspaceComponents } from "./runtime/workspace-components"

const ActionPanel = lazy(() => import("./api-actions/panel"))

export function WorkspacePreview({ displayTitle, apiActionsEnabled, receiptWorkspaceId, fileSources, ...props }: ComponentProps<typeof LiveWorkspaceComponents> & {
    fileSources?: string[]
    apiActionsEnabled?: boolean
    receiptWorkspaceId?: string
    displayTitle?: string
}) {
    // A local rename changes the heading, never the document used for reads or pagination.
    const { title } = props.document
    const hidden = hiddenComponentIds(props.document)
    const components = props.document.components.filter(item => !hidden.has(item.id))
    const allHidden = !components.length && hidden.size > 0
    useBlockStatus(allHidden && props.versionScope ? "ready" : undefined)
    const actions = props.document.apiActions
    const saved = !props.versionScope && props.saved?.document === props.document ? props.saved : null
    const receiptId = !props.versionScope && props.saved?.id === receiptWorkspaceId ? receiptWorkspaceId : undefined
    // A row detail has its own sheet title. Related tables still need their own headings.
    const blocks = components.filter(item => !(item.type === "detail" && item.rowFrom))
    const sameTitle = blocks.length === 1 && blocks[0]?.type === "table" && blocks[0].title === (displayTitle ?? title)
    return (
        <div className="group/preview contents" data-same-title={sameTitle}>
            {allHidden && <p className="py-4 text-label text-muted-foreground">
                {props.editTarget ? "所有组件已隐藏，可在「调整布局」中恢复显示。" : "所有组件已隐藏。"}
            </p>}
            {(!!actions?.length || !!receiptId) && <Suspense fallback={<><BlockIssue status="loading" /><p role="status">正在加载接口操作…</p></>}>
                <ActionPanel key={JSON.stringify([saved?.id, saved?.revision, actions])} actions={actions ?? []} receiptId={receiptId}
                    names={props.sourceNames} saved={saved} enabled={!!apiActionsEnabled} fileSources={fileSources} />
            </Suspense>}
            {!!components.length && <LiveWorkspaceComponents {...props} />}
        </div>
    )
}

type SeparatePreviewProps = {
    feedback?: AssistantReply["feedback"]
    document: WorkspaceDocument
    sourceNames: ReadonlyMap<string, string>
    onClose: (saved: boolean) => void
    onPendingChange: (pending: boolean) => void
}

export function SeparatePreview(props: SeparatePreviewProps) {
    const [draft, setDraft] = useState<DraftLog>(() => ({ id: createClientId() }))
    // Keep the preview read-only after saving. Only its read baseline changes.
    return <DraftLogContext value={draft}>
        <IndependentPreview {...props} onSaved={({ id, revision }) => setDraft({ baseline: { id, revision } })} />
    </DraftLogContext>
}

function IndependentPreview({ document, feedback, sourceNames, onClose, onPendingChange, onSaved }: SeparatePreviewProps & {
    onSaved: (workspace: StoredWorkspace) => void
}) {
    const session = useWorkspaceDraft(null, document, onSaved, feedback?.taskReceipt)
    const progress = feedback?.taskProgress
    const review = progress && requiresDraftReview(progress)
    const saved = session.previewSaved
    useReportPending(session.saving, onPendingChange)
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !session.saving) onClose(!!saved) }}>
            <DialogContent showCloseButton={!session.saving} className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-3xl">
                <DialogHeader>
                    <DialogTitle>新工作台 · {document.title}</DialogTitle>
                    <DialogDescription>这是独立预览，不会更改正在编辑的工作台。</DialogDescription>
                </DialogHeader>
                <div className="min-w-0 overflow-auto">
                    <AssistantNotices feedback={feedback} />
                    {review && <div className="mb-3 mt-1">
                        <TaskSummary progress={progress} />
                    </div>}
                    <WorkspacePreview
                        document={document}
                        saved={null}
                        sourceNames={sourceNames}
                    />
                </div>
                <DialogFooter className="items-center">
                    {session.saveError && <span role="alert" className="text-label text-destructive">{session.saveError}</span>}
                    {saved && <span role="status" className="text-label">已另存为新工作台。</span>}
                    <Button variant="outline" disabled={session.saving} onClick={() => onClose(!!saved)}>返回原工作台</Button>
                    {!saved && (
                        <Button disabled={session.saving} onClick={session.saveDraft}>
                            {session.saving ? "正在保存…" : "另存为新工作台"}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
