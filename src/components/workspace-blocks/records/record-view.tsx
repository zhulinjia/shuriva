import { DisplayLabel } from "../shared/display-label"
import { Alerts, Insight, Pivot } from "./analysis"
import { Calendar, Kanban } from "./schedule"
import type { ReactNode } from "react"
import { recordLayoutFields, type RecordLayout, type RecordView } from "@shared/schemas/workspace-blocks/record-view"
import { forest, type RecordPage } from "./record-page"
import { RecordCards } from "./record-cards"

type Card = (index: number) => ReactNode
type Tree = ReturnType<typeof forest>["items"]
function Branches({ nodes, card }: { nodes: Tree; card: Card }) {
    return <ul className="grid min-w-0 gap-2">{nodes.map(({ index, children }) => <li key={index}>
        {card(index)}
        {children.length > 0 && <details open>
            <summary className="cursor-pointer text-xs text-muted-foreground">子项 {children.length}</summary>
            <div className="ml-2 border-l pl-2"><Branches nodes={children} card={card} /></div>
        </details>}
    </li>)}</ul>
}

function label(page: RecordPage, index: number, field: string) {
    const cell = page.cell(index, field)
    return cell ? <DisplayLabel {...cell} /> : "显示不可用"
}

function body(view: Exclude<RecordView, RecordLayout>, page: RecordPage, card: Card) {
    switch (view.kind) {
        case "pivot": return <Pivot page={page} view={view} />
        case "insight": return <Insight page={page} field={view.valueField} />
        case "alert": return <Alerts page={page} view={view} card={card} />
        case "kanban": return <Kanban page={page} card={card} field={view.groupField} />
        case "calendar": return <Calendar page={page} card={card} field={view.dateField} />
        case "tree": {
            const tree = forest(page, view.idField, view.parentField)
            return <>{tree.incomplete && <p className="pb-2 text-xs text-muted-foreground">部分上级不在本页或层级异常，相关记录已独立列出。</p>}
                <Branches nodes={tree.items} card={card} /></>
        }
        case "timeline": return <ol className="ml-1 space-y-3 border-l pl-4">{page.indices.map(index =>
            <li key={index} className="relative grid gap-1">
                <span className="absolute top-1 -left-5 size-2 rounded-full bg-primary" />
                <span className="text-xs font-medium text-muted-foreground">{label(page, index, view.dateField)}</span>
                {card(index)}
            </li>)}</ol>
    }
}

export default function RecordPresentation({ view, page, partial, selection, actions, retained }: {
    view: RecordView; page: RecordPage; partial: boolean; selection?: Card; actions?: Card; retained?: boolean
}) {
    if (recordLayoutFields(view).some(field => !page.visible.has(field))) {
        return <p role="status" className="p-4 text-sm">展示所需的列已隐藏，请在列设置中开启，或切换为表格。</p>
    }
    const titleField = "titleField" in view ? view.titleField : page.columns[0]!.field
    function card(index: number) {
        const title = label(page, index, titleField)
        return <article className="min-w-0 rounded-lg border bg-card p-3 text-sm wrap-anywhere" key={index}>
            <div className="flex flex-wrap items-center gap-2">{selection?.(index)}{actions?.(index)}<strong className="font-medium">{title}</strong></div>
            <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {page.columns.map(column => column.field === titleField || view.kind === "timeline" && column.field === view.dateField ||
                    view.kind === "kanban" && column.field === view.groupField ? null :
                    <div key={column.field} className="min-w-0">
                        <dt className="inline text-muted-foreground">{column.label ?? column.field} </dt>
                        <dd className="inline">{label(page, index, column.field)}</dd>
                    </div>)}
            </dl>
        </article>
    }
    return <div data-record-view={view.kind} inert={retained} className="max-h-[65dvh] min-w-0 overflow-auto p-3">
        {partial && <p className="mb-2 text-xs text-muted-foreground">仅展示本页记录。</p>}
        {view.kind === "cards" || view.kind === "list"
            ? <RecordCards page={page} view={view} selection={selection} actions={actions} />
            : body(view, page, card)}
    </div>
}
