import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { EditReview } from "./review-workspace-edit"
import { TaskSummary } from "./task-progress"

export function EditReviewDialog({ review, onClose }: { review: EditReview; onClose: (accepted: boolean) => void }) {
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(false) }}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>确认工作台变更</DialogTitle>
                    <DialogDescription>{review.description ?? "此次修改涉及操作或关联绑定，确认后将自动保存。"}</DialogDescription>
                </DialogHeader>
                <div className="max-h-[50vh] space-y-3 overflow-auto">
                    <ul className="list-disc space-y-2 pl-5 text-sm wrap-break-word">
                        {review.changes.map((change, index) => <li key={index}>{change}</li>)}
                    </ul>
                    <TaskSummary progress={review.progress} reviewing />
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onClose(false)}>保留当前草稿</Button>
                    <Button onClick={() => onClose(true)}>确认并保存</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
