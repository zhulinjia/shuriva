import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { EditReview } from "./review-workspace-edit"

export function EditReviewDialog({ review, onClose }: { review: EditReview; onClose: (accepted: boolean) => void }) {
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(false) }}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>确认工作台变更</DialogTitle>
                    <DialogDescription>{review.description ?? "此次修改涉及操作或关联绑定，确认后将自动保存。"}</DialogDescription>
                </DialogHeader>
                <ul className="max-h-[50vh] list-disc space-y-2 overflow-auto pl-5 text-sm wrap-break-word">
                    {review.changes.map((change, index) => <li key={index}>{change}</li>)}
                </ul>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onClose(false)}>保留当前草稿</Button>
                    <Button onClick={() => {
                        review.apply()
                        onClose(true)
                    }}>确认并保存</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
