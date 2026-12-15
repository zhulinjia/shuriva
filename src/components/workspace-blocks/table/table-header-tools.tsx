import type { ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { WorkspaceComponentTitle } from "../shared/query-content"
import { ColumnSettings, type TableLayout } from "./columns"
import { ComputedSettings } from "./computed"
import { TableSearch } from "./filters"
import { TableViews } from "./views"
import { TableRefresh } from "./table-refresh"
import type { TableBlockProps } from "./table-block"

type HeaderProps = Pick<TableBlockProps, "component" | "query" | "source" | "state" | "commitTable" | "result" | "parent" |
    "parentTitle" | "relatedRows" | "toolbar" | "storageKey" | "totals"> & {
    layout: TableLayout
    selection: { trigger: ReactNode; selected: number[]; clear: () => void }
    fullscreen: ReactNode
}

export function TableHeaderTools({
    component, query, source, result, state, relatedRows, parent, parentTitle, toolbar, storageKey, commitTable, totals,
    layout, selection, fullscreen,
}: HeaderProps) {
    const view = state.activeView
    const { fixedCount } = state
    const visible = layout.visible.filter((item) => query.fields.includes(item.field))
    return (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2 max-[540px]:px-2">
            <div className="min-w-0 flex-[1_1_12rem]">
                <WorkspaceComponentTitle title={component.title} source={source} query={query} />
                {component.rowsFrom && parent && (
                    <p role="status" className="mt-1 text-xs wrap-anywhere">
                        已选择「{parentTitle}」中的 {component.rowsFrom.keyField} = {JSON.stringify(parent.key)}
                    </p>
                )}
            </div>
            <TableViews fields={query.fields} columns={layout.columns} value={state.options} views={component.views}
                fixedCount={fixedCount} active={view?.name}
                onSelect={state.selectView}
                onCommit={commitTable && ((views) => {
                    if (view && !views.some((item) => item.name === view.name)) state.selectView()
                    commitTable({ ...component, views: views.length ? views : undefined })
                })} />
            <TableSearch fields={visible.map((item) => item.field)} columns={visible}
                fixedCount={fixedCount} value={state.options} onChange={state.apply} />
            {selection.trigger}
            {toolbar?.({ rows: result.rows, selected: selection.selected, visibleFields: visible.map((column) => column.field) })}
            {state.options?.sorts && (
                <Button size="xs" variant="ghost" onClick={() => state.apply({ ...state.options, sorts: undefined })}>恢复默认排序</Button>
            )}
            {state.options && (
                <Button size="xs" variant="ghost" onClick={() => state.apply()}>恢复默认查询</Button>
            )}
            {state.warning && <p role="alert" className="text-xs text-warning">{state.warning}</p>}
            <ComputedSettings fields={query.fields} columns={component.columns} computed={component.computed}
                onCommit={commitTable && ((next) => {
                    const fields = new Set([...query.fields, ...next.map(({ field }) => field)])
                    const keep = component.columns?.filter((item) => fields.has(item.field))
                    commitTable({ ...component, computed: next.length ? next : undefined, columns: keep?.length ? keep : undefined })
                })} />
            <ColumnSettings originals={query.fields} layout={layout} onFormat={commitTable && ((patch) => {
                const columns = new Map(component.columns?.map((item) => [item.field, item]))
                columns.set(patch.field, { ...columns.get(patch.field), ...patch })
                commitTable({ ...component, columns: [...columns.values()] })
            })} onLayoutCommit={view ? undefined : commitTable && ((columns) => {
                if (!layout.hasChanges) return
                layout.clearOverrides()
                commitTable({ ...component, columns })
            })} />
            <TableRefresh result={result} scheduled={Boolean(storageKey)}
                paused={selection.selected.length > 0 || relatedRows?.selected !== undefined || Boolean(totals?.pending)}
                beforeRefresh={() => {
                    selection.clear()
                    relatedRows?.select()
                }} />
            {fullscreen}
        </div>
    )
}
