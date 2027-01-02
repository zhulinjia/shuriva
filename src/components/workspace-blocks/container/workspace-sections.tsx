import { useState, type ReactNode } from "react"
import { ChevronDownIcon, PanelRightOpenIcon, ExpandIcon } from "lucide-react"
import type { LayoutContainer, LayoutNode, LayoutPanel } from "@shared/schemas/workspace-blocks/layout"
import { visibleNode, nodeId } from "@shared/workspace-layout"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"
import { useBlockStatus } from "../shared/block-status"
import { PanelContext } from "./panel-context"
import { LayoutFlow } from "./layout-flow"
import { LayoutSlot, LayoutSlots } from "./layout-slots"

type PanelState = { expanded?: boolean; tab?: string }
type View = {
    visible: (node: LayoutNode) => boolean
    state: Map<string, PanelState>
    update: (id: string, patch: PanelState) => void
    overlays: string[]
    open: (id: string, show: boolean) => void
}

function Node({ node, view }: { node: LayoutNode; view: View }) {
    if (node.type === "component") return <LayoutSlot id={node.componentId} />
    if (node.type === "panel") return <Panel panel={node} view={view} />
    return <LayoutFlow container={node} visible={view.visible}>{child => <Node node={child} view={view} />}</LayoutFlow>
}

function PanelContent({ panel, view }: { panel: LayoutPanel; view: View }) {
    const groups = new Map<string, LayoutNode[]>()
    for (const item of panel.children) {
        const key = item.tab ?? ""
        if (!groups.has(key)) groups.set(key, [])
        if (view.visible(item)) groups.get(key)!.push(item)
    }
    const tabs = [...groups].filter(([, items]) => items.length)
    const selected = view.state.get(panel.id)?.tab
    const active = tabs.find(([tab]) => selected === tab) ?? tabs[0]
    const render = (items: LayoutNode[]) => <div className="grid min-w-0 grid-cols-1 gap-4">
        {items.map(child => <div key={nodeId(child)} data-layout-node={nodeId(child)} className="grid min-w-0 grid-cols-1 gap-3"
            style={{ height: child.height, overflow: child.height ? "auto" : undefined }}>
            <Node node={child} view={view} />
        </div>)}
    </div>
    if (!active) return null
    return <>
        {panel.text && <p className="text-sm whitespace-pre-wrap text-muted-foreground wrap-anywhere">{panel.text}</p>}
        {tabs.length > 1 ? <Tabs value={active[0]} className="min-w-0"
            onValueChange={tab => view.update(panel.id, { tab: String(tab) })}>
            <div className="overflow-x-auto"><TabsList variant="line" aria-label={panel.title}>
                {tabs.map(([tab]) => <TabsTrigger value={tab} key={tab}>{tab}</TabsTrigger>)}
            </TabsList></div>
            {tabs.map(([tab, nodes]) => <TabsContent className="min-w-0" key={tab} value={tab}>
                {active[0] === tab && render(nodes)}
            </TabsContent>)}
        </Tabs> : render(active[1])}
    </>
}

function Panel({ panel, view }: { panel: LayoutPanel; view: View }) {
    const { id, mode, title } = panel
    const open = mode === "collapse" ? !!view.state.get(id)?.expanded : view.overlays.includes(id)
    // A closed panel is restorable configuration even if no query is mounted.
    useBlockStatus(mode !== "group" && !open ? "ready" : undefined)
    const setOpen = (show: boolean) => {
        if (mode === "collapse") view.update(id, { expanded: show })
        else view.open(id, show)
    }
    const body = (mode === "group" || open) && <PanelContent panel={panel} view={view} />
    const trigger = <Button className="h-auto max-w-full justify-self-start whitespace-normal wrap-anywhere" variant="outline" />
    if (mode === "drawer") return <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger render={trigger}>
            <PanelRightOpenIcon />{title}
        </SheetTrigger>
        <SheetContent className="w-full gap-3 overflow-y-auto p-4 sm:max-w-2xl">
            <SheetTitle className="pr-8 wrap-anywhere">{title}</SheetTitle>{body}
        </SheetContent>
    </Sheet>
    if (mode === "dialog") return <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger render={trigger}>
            <ExpandIcon />{title}
        </DialogTrigger>
        <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-4xl">
            <DialogTitle className="pr-8 wrap-anywhere">{title}</DialogTitle>{body}
        </DialogContent>
    </Dialog>
    return <section className="grid min-w-0 grid-cols-1 gap-3" aria-label={title}>
        <h2 className="text-sm font-semibold wrap-anywhere">{mode === "collapse" ?
            <Button className="h-auto max-w-full whitespace-normal wrap-anywhere" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
                <ChevronDownIcon className={open ? "" : "-rotate-90"} />{title}
            </Button> : title}</h2>
        {body}
    </section>
}

export function WorkspaceSections({ root, hidden, filters, children }: {
    root: LayoutContainer
    hidden: ReadonlySet<string>
    filters?: ReactNode
    children: (id: string) => ReactNode
}) {
    // Keep active tabs and open groups stable when automatic wrapping changes a panel's row.
    const [state, setState] = useState(() => new Map<string, PanelState>())
    const [overlays, setOverlays] = useState<string[]>([])
    const view: View = {
        visible: node => visibleNode(node, hidden),
        state, overlays,
        update(id, patch) {
            setState(previous => new Map(previous).set(id, { ...previous.get(id), ...patch }))
        },
        open(id, show) {
            setOverlays(previous => {
                const index = previous.indexOf(id)
                if (show) return index < 0 ? [...previous, id] : previous
                return index < 0 ? previous : previous.slice(0, index)
            })
        },
    }
    return <PanelContext value={{ open: () => setOverlays([]) }}>
        <LayoutSlots render={children}>
            <LayoutFlow container={root} visible={view.visible} filters={filters}>{node => <Node node={node} view={view} />}</LayoutFlow>
        </LayoutSlots>
    </PanelContext>
}
