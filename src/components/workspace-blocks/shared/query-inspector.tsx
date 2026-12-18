import { lazy, Suspense, useState } from "react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import type { BlockResult } from "./types"

const Statements = lazy(() => import("./query-statements"))

export function QueryInspector({ title, result }: { title: string; result: BlockResult }) {
    const [open, setOpen] = useState(false)
    const inspection = result.inspection
    const ready = !!inspection && result.status === "ready" && !result.pending && !result.failure
    // Do not reopen an old inspection automatically after a rejected read resets the source.
    if (open && !ready) setOpen(false)
    if (!inspection) return null
    return <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger render={<Button type="button" variant="ghost" size="sm" className="px-1.5 text-xs" />}
            disabled={!ready} aria-label="SQL 查询详情" title="查看 SQL 查询详情">
            <span className="inline-flex h-6 min-w-8 items-center justify-center">SQL</span>
        </SheetTrigger>
        <SheetContent className="gap-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
            <SheetHeader className="shrink-0 gap-1 border-b pr-12">
                <SheetTitle>查询详情</SheetTitle>
                <SheetDescription className="line-clamp-2 wrap-anywhere">{title}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 text-sm">
                {open && ready && <Suspense fallback={<p role="status">正在读取查询详情…</p>}>
                    <Statements result={result} inspection={inspection} key={result.updatedAt} />
                </Suspense>}
            </div>
        </SheetContent>
    </Sheet>
}
