import type { ReactNode } from "react"
import type { DisplayDecision } from "@shared/display-plan/evaluate"
import { DisplayStatus } from "./display-status"
import { Button } from "@/components/ui/button"
import { WorkspaceComponentTitle, WorkspaceQueryActions, WorkspaceQueryDescription } from "../shared/query-content"
import { ColumnSettings, type TableLayout } from "./columns"
import { TableSearch } from "./filters"
import { TableViews } from "./views"
import type { TableBlockProps } from "./table-block"

type HeaderProps = Pick<TableBlockProps, "component" | "query" | "source" | "state" | "commitTable" | "result" | "parent" |
    "parentTitle" | "parentKeyTransformed" | "relatedRows" | "toolbar" | "exportControl" | "formula"> & {
    layout: TableLayout
    decisions: ReadonlyMap<string, DisplayDecision[]>
    selection: { selected: number[] }
    fullPage: boolean
    fullscreen: ReactNode
}

export function TableHeaderTools({
    component, query, source, result, state, relatedRows, parent, parentTitle, toolbar, exportControl, commitTable,
    layout, selection, fullPage, fullscreen, decisions, formula, parentKeyTransformed,
}: HeaderProps) {
    const view = state.activeView
    const { fixedCount } = state
    const visible = layout.visible
    const page = { fullPage, rows: fullPage ? result.rows : [], selected: selection.selected, visibleFields: visible.map(column => column.field) }
    const searchable = visible.map(c => c.field).filter(field => !result.disabledFields?.filter.includes(field))
    const hints = new Map(result.filterOptions?.map(option => [option.field, option]))
    const filterColumns = layout.columns.map(c => ({ ...c, filter: hints.get(c.field) }))
    return (
        <div className="@container/table-header flex flex-wrap items-center gap-1.5 border-b px-3 py-2 max-[540px]:px-2">
            <div className="min-w-0 flex-1">
                <WorkspaceComponentTitle title={component.title} source={source} />
                <WorkspaceQueryDescription query={query} />
                <DisplayStatus columns={visible} result={result} decisions={decisions} />
                {component.rowsFrom && parent && !result.failure && (
                    <p role="status" className="mt-1 text-xs wrap-anywhere">
                        已选择「{parentTitle}」中的 {component.rowsFrom.keyField}
                        {!parentKeyTransformed && " = " + JSON.stringify(parent.key)}
                    </p>
                )}
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 @min-[54rem]/table-header:max-w-[calc(100%-19rem)] @max-[54rem]/table-header:order-last @max-[54rem]/table-header:basis-full">
                <TableViews fields={query.fields} columns={layout.columns} value={state.options} views={component.views}
                    fixedCount={fixedCount} active={view?.name}
                    onSelect={state.selectView}
                    onCommit={commitTable && ((views) => {
                        if (view && !views.some((item) => item.name === view.name)) state.selectView()
                        commitTable({ ...component, views: views.length ? views : undefined })
                    })} />
                {!!searchable.length && <TableSearch key={view?.name ?? ""} fields={searchable} columns={filterColumns}
                    fixedCount={fixedCount} value={state.options} onChange={state.apply} />}
                {toolbar?.(page)}
                {state.options?.sorts && (
                    <Button size="xs" variant="ghost" onClick={() => state.apply({ ...state.options, sorts: undefined })}>恢复默认排序</Button>
                )}
                {state.warning && <p role="alert" className="text-xs text-warning">{state.warning}</p>}
                <ColumnSettings layout={layout} formula={formula} transforms={component.transforms} result={result} query={query} onFormat={commitTable && ((patch) => {
                    const columns = new Map(component.columns?.map((item) => [item.field, item]))
                    const next = { ...columns.get(patch.field), ...patch }
                    if (Object.entries(next).some(([key, value]) => key !== "field" && value !== undefined)) {
                        columns.set(patch.field, next)
                    } else columns.delete(patch.field)
                    commitTable({ ...component, columns: columns.size ? [...columns.values()] : undefined })
                })} onLayoutCommit={view ? undefined : commitTable && ((columns) => {
                    if (!layout.hasChanges) return
                    layout.clearOverrides()
                    commitTable({ ...component, columns })
                })} />
            </div>
            <WorkspaceQueryActions id={component.id} title={component.title} result={result} leading={result.transformControl}
                paused={selection.selected.length > 0 || relatedRows?.selected !== undefined}>
                {exportControl?.(page)}
                {fullscreen}
            </WorkspaceQueryActions>
        </div>
    )
}
