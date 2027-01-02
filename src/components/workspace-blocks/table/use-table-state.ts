import type { TableView } from "@shared/schemas/workspace-blocks/table-views"
import type { TableQueryParams } from "@shared/schemas/table-query"
import { useState } from "react"
import type { WorkspaceControl, WorkspaceQuery } from "@shared/schemas/workspace"
import { defaultControlValues, retainControlValues, type Controls } from "../shared/control-values.js"

// Applied query state lives alongside the page offset, even when a panel unmounts.
export type TableQueryState = { local?: Controls; options?: TableQueryParams; viewName?: string }

export function useTableState(localControls: WorkspaceControl[], pageFilters: Controls | undefined, offset: number, onPage: (offset: number) => void,
    current: TableQueryState | undefined, onQuery: (next: TableQueryState) => void,
    initialOrder?: WorkspaceQuery["orderBy"], views?: TableView[], fixedCount = 0,
) {
    const local = current?.local ?? defaultControlValues(localControls)
    const options = current?.options
    const [warning, setWarning] = useState("")
    const activeView = views?.find(({ name }) => name === current?.viewName)
    const { sorts, ...rest } = options ?? {}
    const single = sorts?.length === 1 ? sorts[0] : undefined
    const queryOptions = single ? rest : options
    const table = queryOptions && Object.values(queryOptions).some((value) => value !== undefined) ? queryOptions : undefined

    function apply(next?: TableQueryParams) {
        setWarning("")
        onQuery({ ...current, options: next && Object.values(next).some((value) => value !== undefined) ? next : undefined })
    }

    return {
        localControls, local, options, apply, warning, activeView, fixedCount, applied: fixedCount,
        selectView(view?: TableView) {
            setWarning("")
            onQuery({ ...current, viewName: view?.name, options: view?.options })
        },
        params: { controls: { ...pageFilters, ...local }, offset, orderBy: single, ...(table && { table }) },
        onPage,
        onSort(order: NonNullable<WorkspaceQuery["orderBy"]>, additive = false, defaults?: TableQueryParams["sorts"]) {
            const previous = sorts ?? defaults ?? (initialOrder ? [initialOrder] : [])
            const present = previous.some((item) => item.field === order.field)
            if (additive && previous.length + Number(!present) > 5) {
                setWarning("最多按 5 列排序，请先恢复默认排序。")
                return
            }
            const next = present ? previous.map((item) => item.field === order.field ? order : item) : [...previous, order]
            apply({ ...rest, sorts: additive ? next : [order] })
        },
        onApply(values: Controls): string | void {
            onQuery({ ...current, local: retainControlValues(local, values) })
        },
    }
}
