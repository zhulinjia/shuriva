import { lazy, Suspense, useState } from "react"
import { Workflow } from "lucide-react"
import { Button } from "@/components/ui/button"

const SourceImpactDialog = lazy(() => import("./source-impact-dialog"))

export function SourceImpactButton({ id, disabled, changed, hasDraft }: {
    id: string; disabled: boolean; changed?: boolean; hasDraft: boolean
}) {
    const [open, setOpen] = useState(false)
    return <>
        <Button type="button" size="sm" variant={changed ? "default" : "ghost"} aria-haspopup="dialog"
            aria-label="工作台依赖" title="检查工作台依赖并修复字段" disabled={disabled} onClick={() => setOpen(true)}>
            <Workflow aria-hidden /><span className={changed ? undefined : "hidden sm:inline"}>工作台依赖</span>
        </Button>
        {open && <Suspense fallback={<span role="status" className="text-xs">正在打开…</span>}>
            <SourceImpactDialog id={id} hasDraft={hasDraft} close={() => setOpen(false)} />
        </Suspense>}
    </>
}
