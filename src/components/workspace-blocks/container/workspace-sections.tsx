import { PanelContext } from "./panel-context"
import { useContext, useState, type ReactNode } from "react"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { WorkspacePanel } from "@shared/schemas/workspace-blocks/layout"
import { ChevronDownIcon, PanelRightOpenIcon, ExpandIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"

type Cell = { component: WorkspaceDocument["components"][number]; span: string }
type Render = (cell: Cell) => ReactNode
type Section = { panel: WorkspacePanel; tabs: Map<string, Cell[]> }

function groupCells(cells: Cell[]) {
    const result: (Section | Cell)[] = []
    const sections = new Map<string, Section>()
    for (const cell of cells) {
        const panel = "panel" in cell.component && cell.component.panel
        if (!panel) {
            result.push(cell)
            continue
        }
        let section = sections.get(panel.id)
        if (!section) {
            section = { panel, tabs: new Map() }
            sections.set(panel.id, section)
            result.push(section)
        }
        const key = panel.tab ?? ""
        const list = section.tabs.get(key) ?? []
        list.push(cell)
        section.tabs.set(key, list)
    }
    return result
}

function Panel({ section: { panel, tabs }, render }: { section: Section; render: Render }) {
    const [expanded, expand] = useState(false)
    const panels = useContext(PanelContext)!
    const open = panel.mode === "collapse" ? expanded : panels.current === panel.id
    const setOpen = (show: boolean) => {
        if (panel.mode === "collapse") expand(show)
        else if (show || open) panels.open(show ? panel.id : undefined)
    }
    const { mode, title, text } = panel
    const grid = (cells: Cell[]) => <div className="@container/blocks grid min-w-0 grid-cols-12 gap-4">{cells.map(render)}</div>
    const body = <>
        {text && <p className="text-sm whitespace-pre-wrap text-muted-foreground wrap-anywhere">{text}</p>}
        {tabs.size > 1 ? <Tabs defaultValue={panel.tab} className="min-w-0">
            <div className="overflow-x-auto"><TabsList variant="line" aria-label={title}>
                {Array.from(tabs.keys(), tab => <TabsTrigger value={tab} key={tab}>{tab}</TabsTrigger>)}
            </TabsList></div>
            {Array.from(tabs, ([tab, cells]) => <TabsContent className="min-w-0" key={tab} value={tab}>{grid(cells)}</TabsContent>)}
        </Tabs> : grid(tabs.get(panel.tab ?? "") ?? [])}
    </>
    if (mode === "drawer") return <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger render={<Button className="col-span-full h-auto max-w-full justify-self-start whitespace-normal wrap-anywhere" variant="outline" />}>
            <PanelRightOpenIcon />{title}
        </SheetTrigger>
        <SheetContent className="w-full gap-3 overflow-y-auto p-4 sm:max-w-2xl">
            <SheetTitle className="pr-8 wrap-anywhere">{title}</SheetTitle>{open && body}
        </SheetContent>
    </Sheet>
    if (mode === "dialog") return <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger render={<Button className="col-span-full h-auto max-w-full justify-self-start whitespace-normal wrap-anywhere" variant="outline" />}>
            <ExpandIcon />{title}
        </DialogTrigger>
        <DialogContent className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-4xl">
            <DialogTitle className="pr-8 wrap-anywhere">{title}</DialogTitle>{open && body}
        </DialogContent>
    </Dialog>
    return <section className="col-span-full grid min-w-0 grid-cols-1 gap-3" aria-label={title}>
        <h2 className="text-sm font-semibold wrap-anywhere">{mode === "collapse" ?
            <Button className="h-auto max-w-full whitespace-normal wrap-anywhere" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
                <ChevronDownIcon className={open ? "" : "-rotate-90"} />{title}
            </Button> : title}</h2>
        {(mode === "group" || open) && body}
    </section>
}

export function WorkspaceSections({ cells, children }: { cells: Cell[]; children: Render }) {
    const [current, open] = useState<string>()
    return <PanelContext value={{ current, open }}>{groupCells(cells).map(item => "panel" in item ?
        <Panel key={JSON.stringify(item.panel)} section={item} render={children} /> : children(item))}</PanelContext>
}
