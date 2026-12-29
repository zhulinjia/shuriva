import { createContext, useContext, useLayoutEffect, type Dispatch, type SetStateAction } from "react"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { BlockConfig, BlockResult } from "@/components/workspace-blocks/shared/types"
import { tableControlLabels, type ControlLabels, type Controls } from "@/components/workspace-blocks/shared/control-values"
import { tableDecisions } from "@/components/workspace-blocks/table/cells/display-page"

export type PageFilterOutputs = Map<string, ControlLabels>
export const PageFilterOutputContext = createContext<Dispatch<SetStateAction<PageFilterOutputs>> | null>(null)

// Only share labels for codes already known to the page control. Neither the table's
// private enum choices nor rows are part of the shared state.
export function usePageFilterOutputs(component: BlockConfig<"table">, query: WorkspaceQuery, result: BlockResult, applied?: Controls) {
    const publish = useContext(PageFilterOutputContext)
    const { id, pageFilters } = component
    const { filterOptions, transforms } = result
    const rows = result.rows.length ? result.rows : undefined
    useLayoutEffect(() => {
        if (!publish || !pageFilters?.length || !component.transforms?.length) return
        const page = tableDecisions(component, { rows: rows ?? [], transforms })
        const labels = tableControlLabels(pageFilters, query, filterOptions, rows ?? [], page)
        for (const control of pageFilters) {
            const current = labels.get(control.id)
            if (!current) continue
            const value = applied?.[control.id]
            const codes = control.valueType === "boolean" ? ["true", "false"] : value == null ? [] : [String(value)]
            labels.set(control.id, new Map([...current].filter(([code]) => codes.includes(code))))
        }
        publish(prev => {
            const existing = prev.get(id)
            if (!labels.size) {
                if (!existing) return prev
                const next = new Map(prev)
                next.delete(id)
                return next
            }
            if (existing?.size === labels.size && [...labels].every(([key, values]) => {
                const previous = existing.get(key)
                return previous?.size === values.size && [...values].every(([code, text]) => previous.get(code) === text)
            })) return prev
            return new Map(prev).set(id, labels)
        })
    }, [id, pageFilters, component, query, filterOptions, rows, transforms, applied, publish])
    useLayoutEffect(() => () => publish?.(prev => {
        if (!prev.has(id)) return prev
        const next = new Map(prev)
        next.delete(id)
        return next
    }), [publish, id, pageFilters, component.transforms])
}
