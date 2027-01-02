import { WorkspaceSections } from "@/components/workspace-blocks/container/workspace-sections"
import { layoutRoot } from "@shared/workspace-layout"
import { hiddenComponentIds } from "./component-management"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { EditReview } from "./review-workspace-edit"
import { TaskSummary } from "./task-progress"

export function EditReviewDialog({ review, onClose }: { review: EditReview; onClose: (accepted: boolean) => void }) {
    const preview = review.layoutPreview
    const hidden = preview ? hiddenComponentIds(preview) : new Set<string>()
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(false) }}>
            <DialogContent className={preview && "grid-cols-1 sm:max-w-5xl"}>
                <DialogHeader>
                    <DialogTitle>确认工作台变更</DialogTitle>
                    <DialogDescription>{review.description ?? "此次修改涉及操作或关联绑定，确认后将自动保存。"}</DialogDescription>
                </DialogHeader>
                <div className="max-h-[50vh] min-w-0 space-y-3 overflow-auto">
                    {preview && <section aria-label="布局示意" className="space-y-3">
                        <p className="text-sm text-muted-foreground">布局示意仅显示组件位置，实际换行随画布宽度变化。</p>
                        <WorkspaceSections root={layoutRoot(preview)} hidden={hidden}
                            filters={preview.components.some(c => !hidden.has(c.id) && "pageFilters" in c && c.pageFilters?.length) &&
                                <div className="rounded-md border p-2 text-sm">页面筛选</div>}>
                            {id => <div className="rounded-md border bg-muted p-3 text-sm wrap-anywhere">
                                {preview.components.find(c => c.id === id)?.title}
                            </div>}
                        </WorkspaceSections>
                    </section>}
                    <ul className="list-disc space-y-2 pl-5 text-sm wrap-break-word">
                        {review.changes.map((change, index) => <li key={index}>{change}</li>)}
                    </ul>
                    <TaskSummary progress={review.progress} />
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onClose(false)}>保留当前草稿</Button>
                    <Button onClick={() => onClose(true)}>确认并保存</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
