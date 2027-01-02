import { useContext, type ReactNode } from "react"
import { Pencil, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { EditTargetContext, PanelContext } from "../container/panel-context"

// Nested dialogs and fullscreen views must release the assistant panel before focusing it.
export function CloseOnEdit({ close, children }: { close: () => void; children: ReactNode }) {
    const parent = useContext(EditTargetContext)
    const value = parent && { ...parent, select(id: string, field?: string) { close(); parent.select(id, field) } }
    return <EditTargetContext value={value}>{children}</EditTargetContext>
}

export function EditTargetButton({ id, title, count }: { id: string; title: string; count?: boolean }) {
    const target = useContext(EditTargetContext)
    const panels = useContext(PanelContext)
    if (!target) return null
    const selected = target.targetId === id
    const label = count ? "修改指标卡" : "交给 AI 修改"
    return <Button type="button" size={count ? "sm" : "icon-sm"}
        className={count ? "@max-[19rem]/count:w-7 @max-[19rem]/count:px-0" : undefined}
        title={selected ? "已选中，打开 AI 助手" : label} variant={selected ? "secondary" : "ghost"}
        aria-label={label + "：" + title} aria-controls="workspace-ai-panel" aria-pressed={selected}
        disabled={target.disabled} onClick={() => { panels?.open(); target.select(id) }}>
        {count ? <><Pencil aria-hidden /><span className="@max-[19rem]/count:sr-only">{selected ? "已选中" : "修改"}</span></> :
            <Sparkles aria-hidden />}
    </Button>
}
