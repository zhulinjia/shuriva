import type { ReactNode } from "react"
import { recordLayoutFields, type RecordLayout } from "@shared/schemas/workspace-blocks/record-view"
import type { TableTone } from "@shared/schemas/workspace-blocks/table-format"
import { rowHighlightRule } from "../table/cells/conditions"
import { renderTableValue } from "../table/cells/table-value"
import type { RecordPage } from "./record-page"

type Section = { title?: string; columns: 1 | 2 | 3; fields: string[] }
type Control = (index: number) => ReactNode
type Props = { page: RecordPage; view: RecordLayout; selection?: Control; actions?: Control }

// Inherit contiguous column groups in view order. An explicit empty layout has no body fields.
function displaySections(page: RecordPage, view: RecordLayout): Section[] {
    if (view.sections) return view.sections
    const header = new Set(recordLayoutFields(view))
    const sections: Section[] = []
    for (const { field, group } of page.columns) {
        if (header.has(field)) continue
        const previous = sections.at(-1)
        if (previous && previous.title === group) previous.fields.push(field)
        else sections.push({ title: group, columns: view.kind === "cards" ? 2 : 3, fields: [field] })
    }
    return sections
}

const grids = {
    1: "grid-cols-1",
    2: "grid-cols-1 @min-[13rem]/fields:grid-cols-2",
    3: "grid-cols-1 @min-[13rem]/fields:grid-cols-2 @min-[21rem]/fields:grid-cols-3",
}
const accents = {
    gray: "border-l-muted-foreground", blue: "border-l-blue-500", green: "border-l-emerald-500",
    red: "border-l-red-500", orange: "border-l-orange-500", gold: "border-l-yellow-500", purple: "border-l-purple-500",
} satisfies Record<TableTone, string>

function RecordItem({ page, view, index, sections, selection, actions }: Props & { index: number; sections: Section[] }) {
    const { values, text } = page.card(index)
    const { titleField, subtitleField, statusField, emphasis } = view
    const list = view.kind === "list"
    const highlight = rowHighlightRule(values, page.columns, page.snapshotAt)
    function value(field: string) {
        if (!Object.hasOwn(values, field)) return text.get(field) ?? <span className="text-muted-foreground">显示不可用</span>
        const column = page.visible.get(field)!
        const badge = field === statusField && (!column.format || column.format === "dictionary")
        return renderTableValue(values[field], badge ? { ...column, format: "badge" } : column, values, page.snapshotAt)
    }
    function fieldPair(field: string, prominent: boolean) {
        return <div className="min-w-0" key={field}>
            <dt className="text-xs font-normal text-muted-foreground">{page.visible.get(field)?.label ?? field}</dt>
            <dd className={prominent ? "mt-1 text-lg font-semibold tracking-tight tabular-nums" : "mt-0.5 text-sm tabular-nums"}>
                {value(field)}
            </dd>
        </div>
    }
    const title = value(titleField)
    const content = !!emphasis?.length || sections.length > 0
    return <article className={`@container/record min-w-0 bg-card text-sm wrap-anywhere has-[[role=checkbox][aria-checked=true]]:bg-accent/50 [&_time]:whitespace-normal ${
        list ? "px-3 py-3" : "rounded-lg border p-4 shadow-xs"
    } ${highlight ? "border-l-4 " + accents[highlight.color] : ""} ${highlight?.bold ? "font-semibold" : ""}`}>
        <div className={`flex h-full min-w-0 flex-col gap-3 ${list ? "@min-[42rem]/record:flex-row @min-[42rem]/record:items-center @min-[42rem]/record:gap-5" : ""}`}>
            <header className={`flex min-w-0 items-start gap-2.5 ${list ? content ? "@min-[42rem]/record:w-1/3" : "grow" : ""}`}>
                {selection && <div className="mt-0.5 flex shrink-0">{selection(index)}</div>}
                <div className="grid min-w-0 flex-1 gap-1">
                    <div className="text-base leading-5 font-semibold">{typeof title === "string" ? <strong className="font-semibold">{title}</strong> : title}</div>
                    {subtitleField && <div className="text-xs font-normal text-muted-foreground">{value(subtitleField)}</div>}
                </div>
                {statusField && <div className="max-w-[42%] min-w-0 text-xs" title={page.visible.get(statusField)?.label ?? statusField}>
                    {value(statusField)}
                </div>}
            </header>
            {content && <div className="@container/fields grid min-w-0 flex-1 content-start gap-3">
                {emphasis && <dl className={`grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-x-3 gap-y-2 ${list ? "" : "rounded-md bg-muted/60 p-3"}`}>
                    {emphasis.map(field => fieldPair(field, true))}
                </dl>}
                {sections.map(section => <div className="min-w-0" key={section.fields[0]}>
                    {section.title && <h4 className="mb-2 flex items-center gap-2 text-xs font-medium after:h-px after:flex-1 after:bg-border">{section.title}</h4>}
                    <dl className={`grid gap-x-3 gap-y-2 ${grids[section.columns]}`}>
                        {section.fields.map(field => fieldPair(field, false))}
                    </dl>
                </div>)}
            </div>}
            {actions && <footer className={list ? "ml-auto flex min-w-0 justify-end @min-[42rem]/record:max-w-1/4" :
                "mt-auto flex justify-end border-t pt-3"}>{actions(index)}</footer>}
        </div>
    </article>
}

export function RecordCards(props: Props) {
    const { page, view } = props
    const sections = displaySections(page, view)
    return <div className={view.kind === "cards"
        ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-3"
        : "divide-y overflow-hidden rounded-lg border"}>
        {page.indices.map(index => <RecordItem {...props} key={index} index={index} sections={sections} />)}
    </div>
}
