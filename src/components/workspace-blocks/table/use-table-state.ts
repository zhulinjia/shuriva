import type { TableView } from "@shared/schemas/workspace-blocks/table-views"
import type { TableQueryParams } from "@shared/schemas/table-query"
import { useState } from "react"
import type { WorkspaceControl, WorkspaceQuery } from "@shared/schemas/workspace"
import { defaultControlValues, retainControlValues, type Controls } from "../shared/control-values"

export function useTableState(localControls: WorkspaceControl[], shared: Controls, offset: number, onPage: (offset: number) => void,
    initialOrder?: WorkspaceQuery["orderBy"], views?: TableView[], fixedCount = 0,
) {
    const [local, setLocal] = useState<Controls>(() => defaultControlValues(localControls))
    const [options, setOptions] = useState<TableQueryParams>()
    const [warning, setWarning] = useState("")
    const [selection, setSelection] = useState<TableView>()
    const activeView = views?.find(({ name }) => name === selection?.name)
    if (selection !== activeView && JSON.stringify(selection) !== JSON.stringify(activeView)) {
        setSelection(activeView)
        setOptions(activeView?.options)
    }
    const { sorts, ...rest } = options ?? {}
    const single = sorts?.length === 1 ? sorts[0] : undefined
    const queryOptions = single ? rest : options
    const table = queryOptions && Object.values(queryOptions).some((value) => value !== undefined) ? queryOptions : undefined

    function apply(next?: TableQueryParams) {
        onPage(0)
        setWarning("")
        setOptions(next && Object.values(next).some((value) => value !== undefined) ? next : undefined)
    }

    return {
        localControls, local, options, apply, warning, activeView, fixedCount,
        selectView(view?: TableView) {
            setSelection(view)
            apply(view?.options)
        },
        params: { controls: { ...shared, ...local }, offset, orderBy: single, ...(table && { table }) },
        onPage,
        onSort(order: NonNullable<WorkspaceQuery["orderBy"]>, additive = false) {
            const previous = sorts ?? (initialOrder ? [initialOrder] : [])
            const present = previous.some((item) => item.field === order.field)
            if (additive && !present && previous.length >= 5) {
                setWarning("最多按 5 列排序，请先恢复默认排序。")
                return
            }
            const next = present ? previous.map((item) => item.field === order.field ? order : item) : [...previous, order]
            apply({ ...rest, sorts: additive ? next : [order] })
        },
        onApply(values: Controls) {
            setLocal((current) => retainControlValues(current, values))
            onPage(0)
        },
    }
}
