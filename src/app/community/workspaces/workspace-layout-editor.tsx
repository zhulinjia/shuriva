import { viewLabels } from "@shared/schemas/workspace-blocks/record-view"
import { useState } from "react"
import { ArrowDown, ArrowUp, PanelsTopLeft } from "lucide-react"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { moveCell, panelOrder, occupiesCell, orderVisibleComponents, workspaceWidthLabels, type WorkspaceWidth } from "@shared/workspace-layout"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"

type Components = Extract<WorkspaceDocument, { version: 2 }>["components"]
type Props = { components: Components; onApply?: (components: Components) => void }

function isWidth(value: string): value is WorkspaceWidth {
    return Object.hasOwn(workspaceWidthLabels, value)
}

export function WorkspaceLayoutEditor({ components, onApply }: Props) {
    const [baseline, setBaseline] = useState<Components | null>(null)
    const open = baseline === components
    const visible = panelOrder(components.filter(occupiesCell))
    if (visible.length < 2 && !visible.some(({ layout }) => layout && layout.width !== "full")) return null

    return (
        <Dialog open={open} onOpenChange={(next) => setBaseline(next ? components : null)}>
            <DialogTrigger render={(
                <Button type="button" variant="ghost" size="sm" className="gap-1 aria-disabled:opacity-40 @max-4xl:size-8 @max-4xl:px-0"
                    disabled={!onApply} focusableWhenDisabled aria-label="调整布局" title="调整布局" />
            )}>
                <PanelsTopLeft aria-hidden />
                <span className="@max-4xl:hidden">调整布局</span>
            </DialogTrigger>
            {open && (
                <LayoutDialog
                    components={visible}
                    onCancel={() => setBaseline(null)}
                    onApply={onApply && ((ordered) => {
                        onApply(orderVisibleComponents(components, ordered))
                        setBaseline(null)
                    })}
                />
            )}
        </Dialog>
    )
}

function LayoutDialog({ components, onApply, onCancel }: Props & { onCancel: () => void }) {
    const [rows, setRows] = useState(components)
    const [announcement, announce] = useState("")
    const changed = rows.some((row, i) => row.id !== components[i]?.id || row.layout?.width !== components[i]?.layout?.width)

    function resize(index: number, value: string) {
        const next = rows.slice()
        const component = { ...next[index]! }
        if (value === "auto") delete component.layout
        else if (isWidth(value)) component.layout = { width: value }
        next[index] = component
        setRows(next)
    }

    function move(index: number, to: number, trigger: HTMLButtonElement) {
        if (!rows[to]) return
        const row = rows[index]!
        const next = moveCell(rows, index, to)
        setRows(next)
        announce(`${row.title}已移到第 ${next.indexOf(row) + 1} 位`)
        requestAnimationFrame(() => trigger.focus())
    }

    return (
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 sm:max-w-lg">
            <DialogHeader className="gap-1 pr-8">
                <DialogTitle>调整布局</DialogTitle>
                <DialogDescription>按列表顺序排列组件，窄屏会自动换行。应用后自动保存。
                    {components.some(item => "panel" in item && item.panel) && "跨分组或标签页移动时，将一起移动整组或整页。"}</DialogDescription>
            </DialogHeader>
            <ol className="min-h-0 divide-y overflow-y-auto overscroll-contain">
                {rows.map((item, index) => {
                    const { title, id, layout } = item
                    const panel = "panel" in item && item.panel
                    return (
                        <li key={id} className="flex min-w-0 items-center gap-1 py-2">
                            <span className="w-5 shrink-0 text-caption text-muted-foreground tabular-nums">{index + 1}</span>
                            <span className="min-w-0 flex-1 pr-1 text-label wrap-anywhere">
                                {title}
                                {panel && <span className="block text-caption text-muted-foreground">{[panel.title, panel.tab].filter(Boolean).join(" · ")}</span>}
                                {"recordView" in item && item.recordView && <span className="text-caption text-muted-foreground"> {viewLabels[item.recordView.kind]}</span>}
                            </span>
                            <NativeSelect size="sm" aria-label={title + "宽度"} value={layout?.width ?? "auto"}
                                onChange={(event) => resize(index, event.target.value)}>
                                <option value="auto">自动</option>
                                {Object.entries(workspaceWidthLabels).map(([width, label]) => (
                                    <option key={width} value={width}>{label}</option>
                                ))}
                            </NativeSelect>
                            <Button type="button" variant="ghost" size="icon-sm" className="aria-disabled:opacity-40"
                                aria-label={"上移" + title} title="上移"
                                disabled={index === 0} focusableWhenDisabled onClick={(event) => move(index, index - 1, event.currentTarget)}>
                                <ArrowUp aria-hidden />
                            </Button>
                            <Button type="button" variant="ghost" size="icon-sm" className="aria-disabled:opacity-40"
                                aria-label={"下移" + title} title="下移"
                                disabled={index === rows.length - 1} focusableWhenDisabled
                                onClick={(event) => move(index, index + 1, event.currentTarget)}>
                                <ArrowDown aria-hidden />
                            </Button>
                        </li>
                    )
                })}
            </ol>
            <DialogFooter className="flex-row justify-end">
                <span className="sr-only" role="status">{announcement}</span>
                <Button type="button" variant="outline" onClick={onCancel}>取消</Button>
                <Button type="button" disabled={!changed || !onApply} onClick={() => onApply?.(rows)}>应用布局</Button>
            </DialogFooter>
        </DialogContent>
    )
}
