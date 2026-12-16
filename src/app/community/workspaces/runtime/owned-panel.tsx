import type { ReactNode } from "react"
import type { Subview } from "@shared/schemas/workspace-blocks/layout"
import { Sheet, SheetContent, SheetTitle, SheetHeader, SheetDescription } from "@/components/ui/sheet"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog"

export default function OwnedPanel({ view, label, close, children }: {
    view: Subview
    label?: string
    close: () => void
    children: ReactNode
}) {
    const body = <div className="@container/blocks grid min-h-0 min-w-0 flex-1 auto-rows-min grid-cols-1 gap-4 overflow-auto bg-background p-3">
        {children}
    </div>
    const onOpenChange = (open: boolean) => { if (!open) close() }
    return view.mode === "dialog" ? (
        <Dialog open onOpenChange={onOpenChange}>
            <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
                <DialogHeader className="border-b p-4 pr-10">
                    <DialogTitle className="wrap-anywhere">{view.title}</DialogTitle>
                    <DialogDescription className={label ? "wrap-anywhere" : "sr-only"}>{label ?? "查看明细"}</DialogDescription>
                </DialogHeader>
                {body}
            </DialogContent>
        </Dialog>
    ) : (
        <Sheet open onOpenChange={onOpenChange}>
            <SheetContent className="gap-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-[min(92vw,64rem)]">
                <SheetHeader className="border-b pr-10">
                    <SheetTitle className="wrap-anywhere">{view.title}</SheetTitle>
                    <SheetDescription className={label ? "wrap-anywhere" : "sr-only"}>{label ?? "查看明细"}</SheetDescription>
                </SheetHeader>
                {body}
            </SheetContent>
        </Sheet>
    )
}
