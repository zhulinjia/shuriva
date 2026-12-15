import type { ReactNode } from "react"
import type { DisplayDecision } from "@shared/display-plan/evaluate"
import { DisplayStatus } from "./display-status"
import { Button } from "@/components/ui/button"
import { WorkspaceComponentTitle } from "../shared/query-content"
import { ColumnSettings, type TableLayout } from "./columns"
import { TableSearch } from "./filters"
import { TableViews } from "./views"
import { TableRefresh } from "./table-refresh"
import type { TableBlockProps } from "./table-block"

type HeaderProps = Pick<TableBlockProps, "component" | "query" | "source" | "state" | "commitTable" | "result" | "parent" |
    "parentTitle" | "parentKeyTransformed" | "relatedRows" | "toolbar" | "storageKey" | "formula"> & {
    layout: TableLayout
    decisions: ReadonlyMap<string, DisplayDecision[]>
    selection: { selected: number[]; clear: () => void }
    fullscreen: ReactNode
}

export function TableHeaderTools({
    component, query, source, result, state, relatedRows, parent, parentTitle, toolbar, storageKey, commitTable,
    layout, selection, fullscreen, decisions, formula, parentKeyTransformed,
}: HeaderProps) {
    const view = state.activeView
    const { fixedCount } = state
    const visible = layout.visible
    return (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2 max-[540px]:px-2">
            <div className="min-w-0 flex-[1_1_12rem]">
                <WorkspaceComponentTitle title={component.title} source={source} query={query} />
                <DisplayStatus columns={visible} result={result} decisions={decisions} />
                {component.rowsFrom && parent && (
                    <p role="status" className="mt-1 text-xs wrap-anywhere">
                        已选择「{parentTitle}」中的 {component.rowsFrom.keyField}
                        {!parentKeyTransformed && " = " + JSON.stringify(parent.key)}
                    </p>
                )}
            </div>
            {result.transformControl}
            <TableViews fields={query.fields} columns={layout.columns} value={state.options} views={component.views}
                fixedCount={fixedCount} active={view?.name}
                onSelect={state.selectView}
                onCommit={commitTable && ((views) => {
                    if (view && !views.some((item) => item.name === view.name)) state.selectView()
                    commitTable({ ...component, views: views.length ? views : undefined })
                })} />
            <TableSearch key={view?.name ?? ""} fields={visible.map((item) => item.field)} columns={layout.columns}
                fixedCount={fixedCount} value={state.options} onChange={state.apply} />
            {toolbar?.({ rows: result.rows, selected: selection.selected, visibleFields: visible.map((column) => column.field) })}
            {state.options?.sorts && (
                <Button size="xs" variant="ghost" onClick={() => state.apply({ ...state.options, sorts: undefined })}>恢复默认排序</Button>
            )}
            {state.options && (
                <Button size="xs" variant="ghost" onClick={() => state.apply()}>恢复默认查询</Button>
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
            <TableRefresh result={result} scheduled={Boolean(storageKey)}
                paused={selection.selected.length > 0 || relatedRows?.selected !== undefined}
                beforeRefresh={() => {
                    selection.clear()
                    relatedRows?.select()
                }} />
            {fullscreen}
        </div>
    )
}
