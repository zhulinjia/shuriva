import { createContext, useContext, useLayoutEffect, type Dispatch, type SetStateAction } from "react"
import type { FilterOption } from "@shared/schemas/workspace-results"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"

export type PageFilterOutputs = Map<string, readonly FilterOption[]>
export const PageFilterOutputContext = createContext<Dispatch<SetStateAction<PageFilterOutputs>> | null>(null)

// Share only the verified field associations, never rows or a table's private enum choices.
export function usePageFilterOutputs({ id, pageFilters }: BlockConfig<"table">, options?: readonly FilterOption[]) {
    const publish = useContext(PageFilterOutputContext)
    useLayoutEffect(() => {
        if (!publish || !pageFilters?.length) return
        const outputs = options?.flatMap(({ field, outputField }) =>
            outputField && pageFilters.some(c => c.field === field && c.operator === "eq")
                ? [{ field, outputField }] : [])
        if (!outputs?.length) return
        publish(prev => new Map(prev).set(id, outputs))
        return () => publish(prev => {
            if (prev.get(id) !== outputs) return prev
            const next = new Map(prev)
            next.delete(id)
            return next
        })
    }, [id, pageFilters, options, publish])
}
